import Foundation

struct FixtureCheck: Decodable, Sendable {
    enum Mode: String, Decodable, Sendable {
        case fixture
    }

    enum Status: String, Decodable, Sendable {
        case pending, completed, failed
    }

    struct Result: Decodable, Sendable {
        enum Verdict: String, Decodable, Sendable {
            case supported = "SUPPORTED"
        }

        let verdict: Verdict
        let evidence: String
        let explanation: String
    }

    let id: UUID
    let mode: Mode
    let transcript: String
    let status: Status
    let result: Result?
}
