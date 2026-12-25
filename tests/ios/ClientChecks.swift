import Foundation

@main
struct ClientChecks {
    static func main() async throws {
        let token = String(repeating: "a", count: 32)
        let local = "http://mac.local:3000"
        precondition(DevelopmentBackend.deviceAddress(host: "mac.local") == local)
        precondition(DevelopmentBackend.deviceAddress(host: nil).isEmpty)
        let recording = try await DevelopmentBackend.transcription(address: local, launchToken: token)
        precondition(recording.transcribe)
        let create = try recording.sessionRequest()
        precondition(create.url?.absoluteString == "\(local)/v1/sessions")
        precondition(create.httpMethod == "POST")
        precondition(create.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")
        let id = UUID()
        let prepared = try recording.prepared(with: Data("{\"id\":\"\(id)\"}".utf8))
        precondition(prepared.sessionID == id && recording.sessionID == nil)
        let stop = try prepared.sessionRequest(stopping: id)
        precondition(stop.url?.absoluteString == "\(local)/v1/sessions/\(id)/stop")
        precondition(stop.httpMethod == "POST")
        let transient = try recording.prepared(with: Data(#"{"id":null}"#.utf8))
        precondition(transient.sessionID == nil)
        let attempts = StopAttempts()
        let finalizer = SessionFinalizer { request in
            precondition(!Task.isCancelled && request.url == stop.url)
            try await attempts.post()
        }
        try await finalizer.finish(transient)
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await finalizer.finish(prepared)
        }
        do {
            try await cancelled.value
            preconditionFailure("Expected failed stop")
        } catch AudioStreamClient.Failure.session {}
        await finalizer.retry(for: recording)
        await finalizer.retry(for: recording)
        let count = await attempts.count
        precondition(count == 2)

        let other = try recording.prepared(with: Data("{\"id\":\"\(UUID())\"}".utf8))
        let retries = StopAttempts()
        let rotating = SessionFinalizer { request in
            if request.url == stop.url { throw URLError(.timedOut) }
            try await retries.post()
        }
        try? await rotating.finish(prepared)
        try? await rotating.finish(other)
        await rotating.retry(for: recording)
        let first = await retries.count
        precondition(first == 1)
        await rotating.retry(for: recording)
        let second = await retries.count
        precondition(second == 2)
        precondition((try? recording.prepared(with: Data("{}".utf8))) == nil)
        do {
            _ = try await DevelopmentBackend.transcription(address: "", launchToken: token)
            preconditionFailure("A missing host must be reported separately from a missing credential")
        } catch DevelopmentBackend.Failure.missingHost {}
        let invalid: [(String, String?)] = [(local, nil), (local, ""), (local, "bad"), ("http://example.org", token)]
        for (address, credential) in invalid {
            do {
                _ = try await DevelopmentBackend.transcription(address: address, launchToken: credential)
                preconditionFailure("An unconfigured recording must fail before using the microphone")
            } catch DevelopmentBackend.Failure.pairingRequired {}
        }
        let transport = AudioStreamClient(address: local, token: token)
        precondition(transport?.transcribe == false)
        let speech = AudioStreamClient(address: local, token: token, transcribe: true)
        precondition(speech?.transcribe == true)
        var transcript = LiveTranscript()
        precondition(transcript.isEmpty)
        transcript.apply(SpeechUpdate(kind: .partial, text: "Не"))
        precondition(!transcript.isEmpty)
        transcript.apply(SpeechUpdate(kind: .partial, text: "Не е"))
        precondition(transcript.confirmed.isEmpty && transcript.draft == "Не е")
        let final = Data(#"{"kind":"final","text":"Не е 15%."}"#.utf8)
        transcript.apply(try JSONDecoder().decode(SpeechUpdate.self, from: final))
        precondition(transcript.confirmed == "Не е 15%." && transcript.draft.isEmpty)
        transcript.apply(SpeechUpdate(kind: .final, text: "Пет са."))
        transcript.apply(SpeechUpdate(kind: .partial, text: "Незавършено"))
        transcript.discardDraft()
        precondition(!transcript.isEmpty)
        precondition(transcript.confirmed == "Не е 15%. Пет са." && transcript.draft.isEmpty)
        let healthURL = URL(string: "\(local)/health")!
        let ok = HTTPURLResponse(url: healthURL, statusCode: 200, httpVersion: nil, headerFields: nil)!
        try await DevelopmentBackend.checkConnection(address: local) { request in
            precondition(request.url == healthURL && request.httpMethod == "GET")
            precondition(request.httpBody == nil && request.value(forHTTPHeaderField: "Authorization") == nil)
            return (Data(#"{"status":"ok"}"#.utf8), ok)
        }
        do {
            try await DevelopmentBackend.checkConnection(address: local) { _ in (Data(#"{"status":"error"}"#.utf8), ok) }
            preconditionFailure("An unexpected health response must not indicate a successful connection")
        } catch let error as URLError where error.code == .badServerResponse {}
        precondition(AudioStreamClient(address: local, token: token) != nil)
        precondition(AudioStreamClient(address: local, token: "bad") == nil)
        precondition(AudioStreamClient(address: "http://example.org", token: token) == nil)
        for address in ["file:///tmp", "http://user@localhost", "http://localhost/other"] {
            do {
                try await DevelopmentBackend.checkConnection(address: address) { _ in
                    preconditionFailure("An invalid address must not send a request")
                }
                preconditionFailure("Expected an invalid address")
            } catch DevelopmentBackend.Failure.missingHost {}
            precondition(AudioStreamClient(address: address, token: token) == nil)
        }
    }
}

private actor StopAttempts {
    private(set) var count = 0
    func post() throws {
        count += 1
        if count == 1 { throw URLError(.timedOut) }
    }
}
