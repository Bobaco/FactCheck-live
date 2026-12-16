import Foundation

@main
struct ClientChecks {
    static func main() throws {
        let payload = Data("""
        {
          "id": "46163d17-9992-4630-a932-c5b0d7bc4bb2",
          "mode": "fixture",
          "status": "completed",
          "transcript": "Две плюс две е четири.",
          "result": {"verdict": "SUPPORTED", "evidence": "2 + 2 = 4", "explanation": "Пример"}
        }
        """.utf8)
        let check = try JSONDecoder().decode(FixtureCheck.self, from: payload)
        precondition(check.status == .completed && check.result?.verdict == .supported)
        precondition(check.transcript == "Две плюс две е четири.")

        let token = String(repeating: "a", count: 32)
        let local = "http://mac.local:3000"
        let transport = AudioStreamClient(address: local, token: token)
        precondition(transport?.transcribe == false)
        let speech = AudioStreamClient(address: local, token: token, transcribe: true)
        precondition(speech?.transcribe == true)
        var transcript = LiveTranscript()
        transcript.apply(SpeechUpdate(kind: .partial, text: "Не"))
        transcript.apply(SpeechUpdate(kind: .partial, text: "Не е"))
        precondition(transcript.confirmed.isEmpty && transcript.draft == "Не е")
        let final = Data(#"{"kind":"final","text":"Не е 15%."}"#.utf8)
        transcript.apply(try JSONDecoder().decode(SpeechUpdate.self, from: final))
        precondition(transcript.confirmed == "Не е 15%." && transcript.draft.isEmpty)
        transcript.apply(SpeechUpdate(kind: .final, text: "Пет са."))
        transcript.apply(SpeechUpdate(kind: .partial, text: "Незавършено"))
        transcript.discardDraft()
        precondition(transcript.confirmed == "Не е 15%. Пет са." && transcript.draft.isEmpty)
        let client = try FixtureChecksClient(address: local)
        precondition(client.baseURL.absoluteString == local)
        precondition(AudioStreamClient(address: local, token: token) != nil)
        precondition(AudioStreamClient(address: local, token: "bad") == nil)
        precondition(AudioStreamClient(address: "http://example.org", token: token) == nil)
        for address in ["file:///tmp", "http://user@localhost", "http://localhost/other"] {
            precondition((try? FixtureChecksClient(address: address)) == nil)
            precondition(AudioStreamClient(address: address, token: token) == nil)
        }
    }
}
