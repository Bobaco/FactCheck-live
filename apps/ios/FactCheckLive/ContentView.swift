import SwiftUI

struct ContentView: View {
#if DEBUG
    @AppStorage("fixtureBackendAddress") private var backendAddress = "http://localhost:3000"
    @State private var viewModel = FixtureCheckViewModel()
    @State private var runID: UUID?
#endif

    var body: some View {
#if DEBUG
        NavigationStack {
            Form {
                Section("Локален бекенд") {
                    TextField("Адрес на бекенда", text: $backendAddress, prompt: Text("http://my-mac.local:3000"))
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .disabled(runID != nil)
                }

                Section("Тестов транскрипт") {
                    Button("Пусни тестова проверка", systemImage: "play.fill", action: startCheck)
                        .disabled(runID != nil)
                    if runID != nil {
                        ProgressView("Обработва се…")
                    }
                    if let transcript = viewModel.check?.transcript {
                        Text(transcript)
                    }
                    if let error = viewModel.errorMessage {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.secondary)
                    }
                }

                if let result = viewModel.check?.result {
                    Section("Тестов резултат") {
                        Label("Подкрепено", systemImage: "checkmark.circle")
                            .font(.headline)
                        LabeledContent("Доказателство", value: result.evidence)
                        Text(result.explanation)
                    }
                }
            }
            .navigationTitle("FactCheck Live")
        }
        .task(id: runID) {
            guard runID != nil else { return }
            defer { runID = nil }
            await viewModel.run(address: backendAddress)
        }
#else
        Text("FactCheck Live")
            .font(.title.bold())
            .padding()
#endif
    }

#if DEBUG
    private func startCheck() {
        runID = UUID()
    }
#endif
}

#Preview {
    ContentView()
}
