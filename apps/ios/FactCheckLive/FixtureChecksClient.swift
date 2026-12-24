import Foundation

struct FixtureChecksClient: Sendable {
    enum Failure: LocalizedError {
        case invalidAddress
        case unavailable
        case invalidResponse

        var errorDescription: String? {
            switch self {
            case .invalidAddress:
                String(localized: "Въведи адрес на бекенда, например http://my-mac.local:3000.")
            case .unavailable:
                String(localized: "Тестовата проверка е недостъпна. Провери дали бекендът работи с включен тестов режим.")
            case .invalidResponse:
                String(localized: "Бекендът върна неочакван отговор.")
            }
        }
    }

    let baseURL: URL

    init(address: String) throws {
        guard let components = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.path.isEmpty || components.path == "/",
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              let url = components.url else {
            throw Failure.invalidAddress
        }
        baseURL = url
    }

    func submit(_ id: UUID) async throws -> FixtureCheck {
        try await request(id, method: "PUT")
    }

    func status(_ id: UUID) async throws -> FixtureCheck {
        try await request(id, method: "GET")
    }

    private func request(_ id: UUID, method: String) async throws -> FixtureCheck {
        let url = baseURL
            .appending(path: "fixtures")
            .appending(path: "checks")
            .appending(path: id.uuidString.lowercased())
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        request.httpMethod = method

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw Failure.invalidResponse }
        guard response.statusCode == 200 || (method == "PUT" && response.statusCode == 201) else { throw Failure.unavailable }

        guard let check = try? JSONDecoder().decode(FixtureCheck.self, from: data),
              check.id == id, (check.status == .completed) == (check.result != nil) else {
            throw Failure.invalidResponse
        }
        return check
    }
}
