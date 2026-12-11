import Foundation
import Observation

@MainActor
@Observable
final class FixtureCheckViewModel {
    private(set) var check: FixtureCheck?
    private(set) var errorMessage: String?
    private var activeRequest: (url: URL, id: UUID)?

    func run(address: String) async {
        errorMessage = nil
        check = nil

        do {
            let client = try FixtureChecksClient(address: address)
            let id = activeRequest?.url == client.baseURL ? activeRequest?.id ?? UUID() : UUID()
            activeRequest = (client.baseURL, id)

            var response = try await client.submit(id)
            let clock = ContinuousClock()
            let deadline = clock.now + .seconds(30)
            while response.status == .pending {
                check = response
                guard clock.now < deadline else {
                    errorMessage = String(localized: "Проверката още се обработва. Опитай отново, за да обновиш резултата.")
                    return
                }
                try await Task.sleep(for: .seconds(2))
                response = try await client.status(id)
            }

            check = response
            activeRequest = nil
            if response.status == .failed {
                errorMessage = String(localized: "Тестовата задача се провали. Провери бекенда и опитай отново.")
            }
        } catch {
            if Task.isCancelled { return }
            if error is URLError {
                errorMessage = String(localized: "Връзката прекъсна. Провери адреса на бекенда и Wi‑Fi мрежата.")
            } else {
                errorMessage = error.localizedDescription
            }
        }
    }
}
