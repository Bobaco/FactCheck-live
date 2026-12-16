import AVFAudio
import Foundation
import Network
import os

struct SpeechUpdate: Decodable, Sendable {
    enum Kind: String, Decodable, Sendable { case partial, final }
    let kind: Kind
    let text: String
}

struct LiveTranscript {
    private(set) var confirmed = ""
    private(set) var draft = ""

    mutating func apply(_ update: SpeechUpdate) {
        switch update.kind {
        case .partial:
            draft = update.text
        case .final:
            draft = ""
            if !update.text.isEmpty {
                if !confirmed.isEmpty { confirmed += " " }
                confirmed += update.text
            }
        }
    }

    mutating func discardDraft() { draft = "" }
}

struct AudioStreamClient: Sendable {
    private let request: URLRequest
    let transcribe: Bool

#if DEBUG
    init?(address: String, token: String, transcribe: Bool = false) {
        guard token.wholeMatch(of: /[0-9a-f]{32}/) != nil,
              var parts = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = parts.host?.lowercased(), Self.isLocal(host),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else { return nil }
        parts.scheme = scheme == "https" ? "wss" : "ws"
        parts.path = "/v1/audio"
        guard let url = parts.url else { return nil }
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        self.transcribe = transcribe
        if transcribe { request.setValue("bg-BG", forHTTPHeaderField: "X-Transcription") }
        self.request = request
    }

    private static func isLocal(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") { return true }
        guard let ip = IPv4Address(host)?.rawValue else { return false }
        return host == "127.0.0.1" || ip[0] == 10 ||
            (ip[0] == 172 && (16...31).contains(ip[1])) || (ip[0] == 192 && ip[1] == 168)
    }
#endif

    @concurrent
    func send(_ audio: AsyncStream<[Float]>, sampleRate: Double,
              onReceipt: @MainActor @Sendable (Int) -> Void,
              onTranscript: @MainActor @Sendable (SpeechUpdate) -> Void = { _ in }) async throws {
        guard let input = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                         channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: input, to: output) else {
            throw Failure.conversion
        }

        let session = URLSession(configuration: .ephemeral)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 64 * 1024
        defer {
            socket.cancel(with: .normalClosure, reason: nil)
            session.invalidateAndCancel()
        }
        socket.resume()
        try await withTaskCancellationHandler {
            var total = 0
            for await samples in audio {
                try Task.checkCancellation()
                let pcm = try encode(samples, using: converter)
                guard !pcm.isEmpty else { continue }
                try await socket.send(.data(pcm))
                total += pcm.count
                try await receive(until: String(total), from: socket, onTranscript: onTranscript)
                await onReceipt(total)
            }
            try Task.checkCancellation()
            if transcribe {
                try await socket.send(.string("stop"))
                try await receive(until: "done", from: socket, onTranscript: onTranscript)
            }
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }

    enum Failure: Error { case conversion, invalidReceipt, speechUnavailable }

    private func receive(until expected: String, from socket: URLSessionWebSocketTask,
                         onTranscript: @MainActor @Sendable (SpeechUpdate) -> Void) async throws {
        do {
            while true {
                try Task.checkCancellation()
                guard case let .string(reply) = try await socket.receive() else { throw Failure.invalidReceipt }
                if reply == expected { return }
                guard transcribe,
                      let update = try? JSONDecoder().decode(SpeechUpdate.self, from: Data(reply.utf8)),
                      update.text.utf8.count <= 8192 else { throw Failure.invalidReceipt }
                await onTranscript(update)
            }
        } catch {
            if socket.closeCode == .internalServerError { throw Failure.speechUnavailable }
            throw error
        }
    }

    // Keep resampling state across taps. Feed each sample once, even if the
    // converter requests the input in several smaller pieces.
    private func encode(_ samples: [Float], using converter: AVAudioConverter) throws -> Data {
        let input = converter.inputFormat
        let output = converter.outputFormat
        let capacity = ceil(Double(samples.count) * output.sampleRate / input.sampleRate) + 32
        guard let pcm = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(capacity)) else {
            throw Failure.conversion
        }
        let cursor = OSAllocatedUnfairLock(initialState: 0)
        var error: NSError?
        let result = converter.convert(to: pcm, error: &error) { requested, status in
            let range = cursor.withLock { offset in
                let count = min(Int(requested), samples.count - offset)
                defer { offset += count }
                return offset..<(offset + count)
            }
            guard !range.isEmpty else {
                status.pointee = .noDataNow
                return nil
            }
            let frames = AVAudioFrameCount(range.count)
            guard let chunk = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: frames),
                  let channel = chunk.floatChannelData?[0] else {
                status.pointee = .endOfStream
                return nil
            }
            chunk.frameLength = frames
            _ = UnsafeMutableBufferPointer(start: channel, count: range.count).update(from: samples[range])
            status.pointee = .haveData
            return chunk
        }
        guard result != .error, result != .endOfStream, cursor.withLock({ $0 }) == samples.count,
              let channel = pcm.int16ChannelData?[0] else { throw Failure.conversion }
        return Data(bytes: channel, count: Int(pcm.frameLength) * MemoryLayout<Int16>.size)
    }
}
