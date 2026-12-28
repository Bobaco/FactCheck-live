import Foundation
import Observation

struct ResultSnapshot: Decodable, Sendable {
    let hasPendingWork: Bool
    let pendingExtractions: Int
    let failedExtractions: Int
    let disabledSegments: Int
    let claims: [Claim]

    struct Claim: Decodable, Identifiable, Sendable {
        enum Status: String, Decodable { case pending, completed, failed }
        enum Verdict: String, Decodable {
            case supported = "SUPPORTED"
            case refuted = "REFUTED"
            case insufficient = "INSUFFICIENT_EVIDENCE"
        }

        let id: UUID
        let quote: String
        let status: Status
        let verdict: Verdict?
        let reason: String?
        let statistic: Statistic?
        let evidence: Evidence?
        let difference: Double?

        enum Outcome {
            case pending, failed, supported, rounded, close, refuted, reference, insufficient
        }

        var outcome: Outcome {
            switch status {
            case .pending: return .pending
            case .failed: return .failed
            case .completed: break
            }
            guard let statistic, statistic.isSupported, let evidence, evidence.value != nil, evidence.source != nil else {
                return .insufficient
            }
            guard statistic.country == evidence.country,
                  evidence.observationFlags == nil || evidence.observationFlags == "b" else { return .reference }
            switch (verdict, reason) {
            case (.supported, "rounded_match"): return .rounded
            case (.supported, "approximate_match"): return .close
            case (.supported, "exact_match"): return .supported
            case (.refuted, "different_value") where !statistic.approximate: return .refuted
            default: return .reference
            }
        }
    }

    struct Statistic: Decodable, Sendable {
        enum Unit: String, Decodable { case percent, persons }
        let indicator: String
        let period: String
        let unit: Unit
        let country: String?
        let year: Int
        let value: Double
        let normalizedYear: Bool
        let approximate: Bool

        var isSupported: Bool {
            switch (indicator, period, unit) {
            case ("unemployment_rate", "annual", .percent), ("population", "january_1", .persons): true
            default: false
            }
        }
    }

    struct Evidence: Decodable, Sendable {
        let publisher: String
        let url: String
        let country: String
        let value: Double?
        private let flags: String?
        var observationFlags: String? { flags == "" ? nil : flags }

        var source: URL? {
            guard publisher == "Eurostat", country == "BG",
                  let link = URL(string: url), link.scheme == "https", link.host == "ec.europa.eu",
                  link.user == nil, link.password == nil, link.port == nil,
                  link.path.hasPrefix("/eurostat/api/dissemination/statistics/1.0/data/") else { return nil }
            return link
        }
    }
}

// One model per stored session. A late response cannot update a new recording.
@MainActor
@Observable
final class LiveResults {
    let id: UUID
    private let request: URLRequest
    private(set) var snapshot: ResultSnapshot?
    private(set) var refreshFailed = false
    private(set) var finished = false
    @ObservationIgnored var finalizingUpload: Task<Void, Never>?

    init?(_ client: AudioStreamClient) {
        guard let id = client.sessionID, var request = try? client.sessionRequest(),
              let base = request.url else { return nil }
        self.id = id
        request.url = base.appending(path: id.uuidString).appending(path: "results")
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        self.request = request
    }

    private static let session = URLSession(configuration: .ephemeral)

    func poll(recording: Bool, interval: Duration = .seconds(2),
              fetch: (URLRequest) async throws -> (Data, URLResponse) = { try await session.data(for: $0) }) async {
        guard !finished else { return }
        // A cancelled upload still awaits the bounded Stop POST before returning.
        if !recording { await finalizingUpload?.value }
        var failures = 0
        while !Task.isCancelled {
            do {
                let (data, response) = try await fetch(request)
                try Task.checkCancellation()
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                let next = try JSONDecoder().decode(ResultSnapshot.self, from: data)
                guard Set(next.claims.map(\.id)).count == next.claims.count else { throw URLError(.cannotParseResponse) }
                snapshot = next
                refreshFailed = false
                failures = 0
                // The first read after the audio drain must include the last confirmed phrase.
                if !recording && !next.hasPendingWork {
                    finished = true
                    return
                }
            } catch {
                guard !Task.isCancelled else { return }
                failures += 1
                refreshFailed = true
                if !recording && failures >= 3 { return }
            }
            do { try await Task.sleep(for: interval) } catch { return }
        }
    }
}
