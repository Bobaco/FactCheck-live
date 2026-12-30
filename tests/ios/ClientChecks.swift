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
        precondition(LiveResults(transient) == nil)
        try await checkResults(prepared, id: id, token: token)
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

@MainActor
private func checkResults(_ client: AudioStreamClient, id: UUID, token: String) async throws {
    guard let results = LiveResults(client) else { preconditionFailure("Missing stored session") }
    let endpoint = URL(string: "http://mac.local:3000/v1/sessions/\(id)/results")!
    let ok = HTTPURLResponse(url: endpoint, statusCode: 200, httpVersion: nil, headerFields: nil)!
    let claimID = UUID()
    let source = "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/une_rt_a?geo=BG"
    let final = """
    {"hasPendingWork":false,"pendingExtractions":0,"failedExtractions":0,"disabledSegments":0,
     "claims":[{"id":"\(claimID)","quote":"Безработицата беше 4%.","status":"completed",
     "verdict":"SUPPORTED","reason":"rounded_match","difference":0.2,
     "statistic":{"indicator":"unemployment_rate","unit":"percent","country":"BG","year":2024,
     "period":"annual","value":4,"normalizedYear":false,"approximate":false},
     "evidence":{"publisher":"Eurostat","country":"BG","url":"\(source)","value":4.2,"flags":"b"}}]}
    """
    let waiting = """
    {"hasPendingWork":true,"pendingExtractions":0,"failedExtractions":0,"disabledSegments":0,
     "claims":[{"id":"\(claimID)","quote":"Безработицата беше 4%.","status":"pending",
     "verdict":null,"reason":null,"difference":null,"statistic":null,"evidence":null}]}
    """
    var reads = 0
    await results.poll(recording: false, interval: .zero) { request in
        precondition(request.url == endpoint && request.httpMethod == "GET" && request.httpBody == nil)
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)")
        reads += 1
        precondition(reads <= 2)
        if reads == 1 { return (Data(waiting.utf8), ok) }
        precondition(results.snapshot?.claims.first?.outcome == .pending)
        return (Data(final.utf8), ok)
    }
    precondition(results.finished && reads == 2 && results.snapshot?.claims.count == 1)
    guard let claim = results.snapshot?.claims.first else { preconditionFailure("Missing result") }
    precondition(claim.id == claimID && claim.outcome == .rounded && claim.difference == 0.2)
    precondition(claim.evidence?.observationFlags == "b" && claim.evidence?.source?.absoluteString == source)
    precondition(claim.statistic?.value == 4 && claim.evidence?.value == 4.2)

    func decoded(_ json: String) throws -> ResultSnapshot.Claim {
        try JSONDecoder().decode(ResultSnapshot.self, from: Data(json.utf8)).claims[0]
    }
    let unsafe = try decoded(final.replacingOccurrences(of: source, with: "https://ec.europa.eu.example.com/"))
    precondition(unsafe.evidence?.source == nil && unsafe.outcome == .insufficient)
    let mismatch = try decoded(final.replacingOccurrences(of: "unemployment_rate", with: "population"))
    precondition(mismatch.outcome == .insufficient)
    let refuted = try decoded(final.replacingOccurrences(of: "rounded_match", with: "different_value")
        .replacingOccurrences(of: "SUPPORTED", with: "REFUTED"))
    precondition(refuted.outcome == .refuted)
    let reference = try decoded(final.replacingOccurrences(of: "rounded_match", with: "missing_country")
        .replacingOccurrences(of: "SUPPORTED", with: "INSUFFICIENT_EVIDENCE"))
    precondition(reference.outcome == .reference)
    let empty = try decoded(final.replacingOccurrences(of: #""flags":"b""#, with: #""flags":"""#)
        .replacingOccurrences(of: "rounded_match", with: "exact_match")
        .replacingOccurrences(of: "4.2", with: "4"))
    precondition(empty.outcome == .supported && empty.evidence?.observationFlags == nil)
    let combined = try decoded(final.replacingOccurrences(of: #""flags":"b""#, with: #""flags":"bp""#))
    precondition(combined.outcome == .reference)
    let failed = try decoded(waiting.replacingOccurrences(of: #""status":"pending""#, with: #""status":"failed""#))
    precondition(failed.outcome == .failed)

    guard let interrupted = LiveResults(client) else { preconditionFailure() }
    var stopCompleted = false
    let upload = Task { @MainActor in
        await Task.yield()
        precondition(Task.isCancelled)
        stopCompleted = true
    }
    interrupted.finalizingUpload = upload
    upload.cancel()
    await interrupted.poll(recording: false, interval: .zero) { _ in
        precondition(stopCompleted, "Reading too early can miss a final transcript")
        return (Data(final.utf8), ok)
    }
    precondition(interrupted.finished && interrupted.snapshot?.claims.first?.id == claimID)

    guard let live = LiveResults(client) else { preconditionFailure() }
    let recording = Task {
        var calls = 0
        await live.poll(recording: true, interval: .zero) { _ in
            calls += 1
            if calls == 1 { return (Data(final.utf8), ok) }
            withUnsafeCurrentTask { $0?.cancel() }
            return (Data(waiting.utf8), ok)
        }
        precondition(calls == 2)
    }
    await recording.value
    precondition(!live.finished && live.snapshot?.claims.first?.outcome == .rounded)
    var errors = 0
    await live.poll(recording: false, interval: .zero) { _ in
        errors += 1
        precondition(errors <= 3)
        throw URLError(.timedOut)
    }
    precondition(live.refreshFailed && errors == 3 && live.snapshot?.claims.first?.id == claimID)
    await live.poll(recording: false, interval: .zero) { _ in (Data(final.utf8), ok) }
    precondition(live.finished && !live.refreshFailed)
}
