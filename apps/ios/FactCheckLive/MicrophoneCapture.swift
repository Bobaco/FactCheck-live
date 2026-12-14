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

    private var startTask: Task<Void, Never>?
    @ObservationIgnored private var meterTask: Task<Void, Never>?
    @ObservationIgnored private var levelsContinuation: AsyncStream<Double>.Continuation?
    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var configurationObserver: (id: UUID, token: NSObjectProtocol)?

    var isStarting: Bool { startTask != nil }

    func start() {
        guard !isStarting, !isRecording else { return }
        message = nil

        startTask = Task { [weak self] in
            let granted = await AVAudioApplication.requestRecordPermission()
            guard !Task.isCancelled, let self else { return }
            startTask = nil

            guard granted else {
                message = String(localized: "Разреши достъпа до микрофона в Настройки.")
                return
            }

            do {
                try beginCapture()
            } catch {
                stop()
                message = String(localized: "Микрофонът не може да стартира. Опитай отново.")
            }
        }
    }

    func stop() {
        startTask?.cancel()
        startTask = nil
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
                stop()
                message = String(localized: "Записът беше прекъснат. Натисни „Започни запис“, за да продължиш.")
            }
        }
    }

    private func beginCapture() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement)
        try session.setActive(true)

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            try session.setActive(false, options: .notifyOthersOnDeactivation)
            message = String(localized: "Няма достъпен микрофон.")
            return
        }

        let (levels, continuation) = AsyncStream<Double>.makeStream(bufferingPolicy: .bufferingNewest(1))
        // Only a meter reading crosses threads. The audio buffer stays in the tap.
        input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { @Sendable buffer, _ in
            guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
            var peak: Float = 0
            vDSP_maxmgv(samples, vDSP_Stride(buffer.stride), &peak, vDSP_Length(buffer.frameLength))
            continuation.yield(Double(min(peak, 1)))
        }
        levelsContinuation = continuation
        self.engine = engine
        let observationID = UUID()
        let token = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            // Leave the engine's notification queue before tearing down capture.
            Task { @MainActor [weak self] in
                guard let self, configurationObserver?.id == observationID else { return }
                stop()
                message = String(localized: "Аудиоустройството се промени. Натисни „Започни запис“, за да продължиш.")
            }
        }
        configurationObserver = (observationID, token)
        try engine.start()
        isRecording = true

        meterTask = Task { [weak self] in
            for await peak in levels {
                guard !Task.isCancelled else { break }
                self?.level = peak
            }
        }
    }
}
