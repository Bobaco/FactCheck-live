import AVFAudio
import Foundation
import Network
import os

#if DEBUG
import Security

enum DevelopmentBackend {
    static var defaultAddress: String {
#if targetEnvironment(simulator)
        "http://localhost:3000"
#else
        deviceAddress(host: Bundle.main.object(forInfoDictionaryKey: "FactCheckMacHost") as? String)
#endif
    }

    static func deviceAddress(host: String?) -> String {
        guard let host, !host.isEmpty else { return "" }
        return "http://\(host):3000"
    }

    fileprivate static func localAddress(_ address: String) -> URLComponents? {
        guard var parts = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = parts.host?.lowercased(), isLocal(host),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else { return nil }
        parts.scheme = scheme
        return parts
    }

    private static func isLocal(_ host: String) -> Bool {
        if host == "localhost" || host.hasSuffix(".local") { return true }
        guard let ip = IPv4Address(host)?.rawValue else { return false }
        return host == "127.0.0.1" || ip[0] == 10 ||
            (ip[0] == 172 && (16...31).contains(ip[1])) || (ip[0] == 192 && ip[1] == 168)
    }

    static func checkConnection(
        address: String = defaultAddress,
        fetch: @Sendable (URLRequest) async throws -> (Data, URLResponse) = { try await URLSession.shared.data(for: $0) }
    ) async throws {
        guard let base = localAddress(address)?.url else { throw Failure.missingHost }
        let request = URLRequest(url: base.appending(path: "health"), cachePolicy: .reloadIgnoringLocalCacheData,
                                 timeoutInterval: 8)
        let (data, response) = try await fetch(request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let health = try? JSONDecoder().decode([String: String].self, from: data),
              health["status"] == "ok" else { throw URLError(.badServerResponse) }
    }

    enum Failure: LocalizedError {
        case missingHost, pairingRequired, keychain

        var errorDescription: String? {
            switch self {
            case .missingHost:
                String(localized: "Липсва адресът на Mac в локалната Debug конфигурация.")
            case .pairingRequired:
                String(localized: "Свържи устройството с бекенда от Mac чрез apps/ios/pair.mjs.")
            case .keychain:
                String(localized: "Няма достъп до Keychain. Отключи телефона и отвори приложението отново.")
            }
        }
    }

    // Pair once using the Mac's developer tools. Both Run and Home Screen
    // launches then use the Keychain entry for that specific backend.
    @concurrent
    static func transcription(
        address: String = defaultAddress,
        launchToken: String? = ProcessInfo.processInfo.environment["AUDIO_STREAM_TOKEN"]
    ) async throws -> AudioStreamClient {
        guard !address.isEmpty else { throw Failure.missingHost }
        var token = launchToken ?? ""
#if os(iOS)
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "FactCheckLive.debug.audio",
            kSecAttrAccount as String: address,
        ]
        if token.isEmpty {
            var query = item
            query[kSecReturnData as String] = true
            var value: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &value)
            if status == errSecItemNotFound { throw Failure.pairingRequired }
            guard status == errSecSuccess, let data = value as? Data else { throw Failure.keychain }
            token = String(decoding: data, as: UTF8.self)
        }
#endif
        guard let client = AudioStreamClient(address: address, token: token, transcribe: true) else {
            throw Failure.pairingRequired
        }
#if os(iOS)
        if launchToken?.isEmpty == false {
            let attributes: [String: Any] = [
                kSecValueData as String: Data(token.utf8),
                kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            ]
            var status = SecItemUpdate(item as CFDictionary, attributes as CFDictionary)
            if status == errSecItemNotFound {
                let newItem = item.merging(attributes) { _, value in value }
                status = SecItemAdd(newItem as CFDictionary, nil)
            }
            guard status == errSecSuccess else { throw Failure.keychain }
        }
#endif
        return client
    }
}
#endif

struct SpeechUpdate: Decodable, Sendable {
    enum Kind: String, Decodable, Sendable { case partial, final }
    let kind: Kind
    let text: String
}

struct LiveTranscript {
    private(set) var confirmed = ""
    private(set) var draft = ""
    var isEmpty: Bool { confirmed.isEmpty && draft.isEmpty }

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
    private var request: URLRequest
    private(set) var sessionID: UUID?
    let transcribe: Bool

#if DEBUG
    init?(address: String, token: String, transcribe: Bool = false) {
        let token = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard token.wholeMatch(of: /[0-9a-f]{32}/) != nil,
              var parts = DevelopmentBackend.localAddress(address) else { return nil }
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        parts.path = "/v1/audio"
        guard let url = parts.url else { return nil }
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        self.transcribe = transcribe
        if transcribe { request.setValue("bg-BG", forHTTPHeaderField: "X-Transcription") }
        self.request = request
    }
#endif

    func sessionRequest(stopping id: UUID? = nil) throws -> URLRequest {
        guard let url = request.url,
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw Failure.session
        }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = "/v1/sessions"
        if let id { parts.path += "/\(id.uuidString)/stop" }
        guard let endpoint = parts.url else { throw Failure.session }
        var result = URLRequest(url: endpoint, timeoutInterval: 5)
        result.httpMethod = "POST"
        result.setValue(request.value(forHTTPHeaderField: "Authorization"), forHTTPHeaderField: "Authorization")
        return result
    }

    // Prepare before starting the microphone so the initial audio buffer cannot overflow.
    func startingSession() async throws -> Self {
        guard transcribe else { return self }
        await SessionFinalizer.shared.retry(for: self)
        try Task.checkCancellation()
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: sessionRequest())
        guard let response = response as? HTTPURLResponse, [200, 201].contains(response.statusCode) else { throw Failure.session }
        return try prepared(with: data)
    }

    func prepared(with data: Data) throws -> Self {
        struct Session: Decodable {
            let id: UUID?
            enum Key: CodingKey { case id }
            init(from decoder: Decoder) throws {
                id = try decoder.container(keyedBy: Key.self).decode(UUID?.self, forKey: .id)
            }
        }
        var stream = self
        stream.sessionID = try JSONDecoder().decode(Session.self, from: data).id
        stream.request.setValue(stream.sessionID?.uuidString, forHTTPHeaderField: "X-Session-Id")
        return stream
    }

    @concurrent
    func send(_ audio: AsyncStream<[Float]>, sampleRate: Double,
              onReceipt: @MainActor @Sendable (Int) -> Void,
              onTranscript: @MainActor @Sendable (SpeechUpdate) -> Void = { _ in }) async throws {
        do {
            try await upload(audio, sampleRate: sampleRate, onReceipt: onReceipt, onTranscript: onTranscript)
        } catch {
            try? await SessionFinalizer.shared.finish(self)
            throw error
        }
        try await SessionFinalizer.shared.finish(self)
    }

    private func upload(_ audio: AsyncStream<[Float]>, sampleRate: Double,
                        onReceipt: @MainActor @Sendable (Int) -> Void,
                        onTranscript: @MainActor @Sendable (SpeechUpdate) -> Void) async throws {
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
                total += pcm.count
                try await exchange(.data(pcm), expecting: String(total), over: socket, onTranscript: onTranscript)
                await onReceipt(total)
            }
            try Task.checkCancellation()
            if transcribe {
                try await exchange(.string("stop"), expecting: "done", over: socket, onTranscript: onTranscript)
            }
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }

    enum Failure: Error { case conversion, invalidReceipt, speechUnavailable, session }

    private func exchange(_ message: URLSessionWebSocketTask.Message, expecting expected: String,
                          over socket: URLSessionWebSocketTask,
                          onTranscript: @MainActor @Sendable (SpeechUpdate) -> Void) async throws {
        do {
            try await socket.send(message)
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

// Keep only IDs by backend. Retry with the current credentials on the next recording.
actor SessionFinalizer {
    static let shared = SessionFinalizer()
    private var pending: [URL: [UUID]] = [:]
    private let post: @Sendable (URLRequest) async throws -> Void

    init(post: @escaping @Sendable (URLRequest) async throws -> Void = { request in
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = 5
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        let (_, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else { throw AudioStreamClient.Failure.session }
    }) {
        self.post = post
    }

    func retry(for client: AudioStreamClient) async {
        guard let url = try? client.sessionRequest().url, pending[url]?.isEmpty == false else { return }
        // Try one per recording. A failed retry moves to the back of the queue.
        let id = pending[url, default: []].removeFirst()
        try? await stop(client, id: id, url: url)
    }

    func finish(_ client: AudioStreamClient) async throws {
        guard let id = client.sessionID, let url = try client.sessionRequest().url else { return }
        try await stop(client, id: id, url: url)
    }

    private func stop(_ client: AudioStreamClient, id: UUID, url: URL) async throws {
        let request = try client.sessionRequest(stopping: id)
        do {
            // Cancellation of the microphone upload must not cancel the stop POST.
            try await Task.detached { [post] in try await post(request) }.value
            pending[url]?.removeAll { $0 == id }
        } catch {
            if pending[url]?.contains(id) != true { pending[url, default: []].append(id) }
            throw AudioStreamClient.Failure.session
        }
    }
}
