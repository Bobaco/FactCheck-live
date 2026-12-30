import Accelerate
import AVFAudio
import Foundation
import Observation

@MainActor
@Observable
final class MicrophoneCapture {
    private(set) var isRecording = false
    private(set) var level = 0.0
    private(set) var message: String?
    private(set) var receivedBytes: Int?
    private(set) var transcript = LiveTranscript()
    private(set) var results: LiveResults?
    private(set) var isFinishing = false

    private var startTask: Task<Void, Never>?
    @ObservationIgnored private var meterTask: Task<Void, Never>?
    @ObservationIgnored private var uploadTask: Task<Void, Never>?
    @ObservationIgnored private var speechInput: AsyncStream<[Float]>.Continuation?
    @ObservationIgnored private var finishTimeout: Task<Void, Never>?
    @ObservationIgnored private var levelsContinuation: AsyncStream<Double>.Continuation?
    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var configurationObserver: (id: UUID, token: NSObjectProtocol)?
#if DEBUG
    @ObservationIgnored private let transcription = Task { try await DevelopmentBackend.transcription() }
#endif

    var isStarting: Bool { startTask != nil }

    func start() {
        guard !isStarting, !isRecording, !isFinishing else { return }
        message = nil
        receivedBytes = nil

        startTask = Task { [weak self] in
            let stream: AudioStreamClient?
#if DEBUG
            guard let transcription = self?.transcription else { return }
            do {
                stream = try await transcription.value
            } catch {
                guard !Task.isCancelled else { return }
                self?.startTask = nil
                self?.message = error.localizedDescription
                return
            }
            guard !Task.isCancelled else { return }
#else
            stream = nil
#endif
            let granted = await AVAudioApplication.requestRecordPermission()
            guard !Task.isCancelled, let self else { return }

            guard granted else {
                startTask = nil
                message = String(localized: "Разреши достъпа до микрофона в Настройки.")
                return
            }

            let prepared: AudioStreamClient?
            do {
                prepared = try await stream?.startingSession()
            } catch {
                guard !Task.isCancelled else { return }
                startTask = nil
                message = String(localized: "Сесията не стартира. Провери връзката с Mac и настройките на бекенда.")
                return
            }
            var transferred = false
            defer {
                if !transferred, let prepared {
                    Task { try? await SessionFinalizer.shared.finish(prepared) }
                }
            }
            guard !Task.isCancelled else { return }
            startTask = nil
            do {
                transferred = try beginCapture(stream: prepared)
            } catch {
                stop()
                message = String(localized: "Микрофонът не може да стартира. Опитай отново.")
            }
        }
    }

    // User Stop drains already captured frames. Interruptions cancel immediately.
    func finish() {
        guard !isFinishing else { return }
        guard let speechInput else { return stop() }
        isFinishing = true
        stopEngine()
        speechInput.finish()
        finishTimeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled, let self else { return }
            stop()
            message = String(localized: "Времето за изчакване изтече. Последните думи може да липсват.")
        }
    }

    func stop() {
        startTask?.cancel()
        startTask = nil
        if let uploadTask {
            results?.finalizingUpload = uploadTask
            uploadTask.cancel()
        }
        clearUpload()
        stopEngine()
    }

    func interrupt() {
        guard isStarting || isRecording || isFinishing else { return }
        stop()
        message = String(localized: "Записът беше прекъснат. Стартирай го отново.")
    }

    private func clearUpload() {
        finishTimeout?.cancel()
        finishTimeout = nil
        speechInput = nil
        transcript.discardDraft()
        isFinishing = false
        uploadTask = nil
    }

    private func stopEngine() {
        guard let engine else { return }

        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver.token)
            self.configurationObserver = nil
        }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        levelsContinuation?.finish()
        levelsContinuation = nil
        meterTask?.cancel()
        meterTask = nil
        self.engine = nil
        isRecording = false
        level = 0

        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            message = String(localized: "Микрофонът спря, но аудиосесията не можа да се изключи.")
        }
    }

    func monitorInterruptions() async {
        let interruptionTypes = NotificationCenter.default
            .notifications(named: AVAudioSession.interruptionNotification)
            .compactMap { $0.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt }
        for await type in interruptionTypes {
            if type == AVAudioSession.InterruptionType.began.rawValue, isRecording {
                interrupt()
            }
        }
    }

    private func beginCapture(stream: AudioStreamClient?) throws -> Bool {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement)
        try session.setActive(true)

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let hardware = input.inputFormat(forBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, hardware.channelCount > 0,
              format.sampleRate > 0, format.channelCount > 0, format.commonFormat == .pcmFormatFloat32 else {
            try session.setActive(false, options: .notifyOthersOnDeactivation)
            message = String(localized: "Няма достъпен микрофон.")
            return false
        }

        let (levels, continuation) = AsyncStream<Double>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let observationID = UUID()
        let audio = stream.map { _ in AsyncStream<[Float]>.makeStream(bufferingPolicy: .bufferingOldest(12)) }
        let sink = audio?.continuation
        input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { @Sendable [weak self] buffer, _ in
            guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
            var peak: Float = 0
            vDSP_maxmgv(samples, vDSP_Stride(buffer.stride), &peak, vDSP_Length(buffer.frameLength))
            continuation.yield(Double(min(peak, 1)))

            // The tap owns the buffer. Copy only the first channel for the upload task.
            guard let sink else { return }
            let count = Int(buffer.frameLength)
            let mono = buffer.stride == 1
                ? Array(UnsafeBufferPointer(start: samples, count: count))
                : (0..<count).map { samples[$0 * buffer.stride] }
            if case .dropped = sink.yield(mono) {
                sink.finish()
                Task { @MainActor [weak self] in
                    guard let self, configurationObserver?.id == observationID else { return }
                    stop()
                    message = String(localized: "Връзката изостана и част от звука се изгуби. Опитай отново.")
                }
            }
        }
        levelsContinuation = continuation
        self.engine = engine
        let token = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            // Leave the engine's notification queue before tearing down capture.
            Task { @MainActor [weak self] in
                guard let self, configurationObserver?.id == observationID else { return }
                stop()
                message = String(localized: "Аудиоустройството се промени. Стартирай записа отново.")
            }
        }
        configurationObserver = (observationID, token)
        try engine.start()
        transcript = LiveTranscript()
        results = stream.flatMap(LiveResults.init)
        isRecording = true

        if let stream, let audio {
            receivedBytes = 0
            if stream.transcribe { speechInput = audio.continuation }
            let sampleRate = format.sampleRate
            uploadTask = Task { [weak self] in
                do {
                    try await stream.send(audio.stream, sampleRate: sampleRate, onReceipt: { [weak self] bytes in
                        guard !Task.isCancelled else { return }
                        self?.receivedBytes = bytes
                    }, onTranscript: { [weak self] update in
                        guard !Task.isCancelled else { return }
                        self?.transcript.apply(update)
                    })
                    guard !Task.isCancelled, let self else { return }
                    clearUpload()
                    if stream.transcribe && transcript.confirmed.isEmpty {
                        message = String(localized: "Не беше разпозната реч.")
                    }
                } catch {
                    guard !Task.isCancelled, let self else { return }
                    stop()
                    if case AudioStreamClient.Failure.speechUnavailable = error {
                        message = String(localized: "Разпознаването или запазването на текста прекъсна. Провери бекенда.")
                    } else if case AudioStreamClient.Failure.session = error {
                        message = String(localized: "Записът спря, но Mac не потвърди края на сесията.")
                    } else {
                        message = String(localized: "Няма връзка с Mac. Провери бекенда, Wi-Fi и достъпа до локалната мрежа.")
                    }
                }
            }
        }

        meterTask = Task { [weak self] in
            for await peak in levels {
                guard !Task.isCancelled else { break }
                self?.level = peak
            }
        }
        return true
    }
}
