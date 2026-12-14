import SwiftUI

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var microphone = MicrophoneCapture()
#if DEBUG
    @AppStorage("fixtureBackendAddress") private var backendAddress = "http://localhost:3000"
    @State private var audioToken = ""
    @State private var viewModel = FixtureCheckViewModel()
    @State private var runID: UUID?
#endif

    var body: some View {
        NavigationStack {
            Form {
                microphoneSection
#if DEBUG
                Section("Локален бекенд") {
                    TextField("Адрес на бекенда", text: $backendAddress, prompt: Text("http://my-mac.local:3000"))
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .disabled(runID != nil || microphone.isStarting || microphone.isRecording)
                }

                Section {
                    SecureField("Временен ключ за звук", text: $audioToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .disabled(microphone.isStarting || microphone.isRecording)
                    Button("Предавай към Mac", systemImage: "waveform") {
                        microphone.startStreaming(address: backendAddress, token: audioToken)
                    }
                    .disabled(audioToken.isEmpty || microphone.isStarting || microphone.isRecording)
                    if let bytes = microphone.receivedBytes {
                        LabeledContent("Бекендът получи", value: "\(bytes) байта")
                    }
                } header: {
                    Text("Предаване на звук")
                } footer: {
                    Text("Използвай само доверена Wi-Fi мрежа. При HTTP звукът и временният ключ се изпращат без криптиране.")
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
#endif
            }
            .navigationTitle("FactCheck Live")
        }
        .task {
            await microphone.monitorInterruptions()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && microphone.isRecording) {
                microphone.stop()
            }
        }
        .onDisappear(perform: microphone.stop)
#if DEBUG
        .task(id: runID) {
            guard runID != nil else { return }
            defer { runID = nil }
            await viewModel.run(address: backendAddress)
        }
#endif
    }

    private var microphoneSection: some View {
        Section("Микрофон") {
            if microphone.isRecording {
                Button("Спри записа", systemImage: "stop.fill", action: microphone.stop)
                Label(microphone.receivedBytes == nil ? "Записва се" : "Предаване към Mac", systemImage: "mic.fill")
                ProgressView("Ниво на микрофона", value: microphone.level)
            } else {
                Button("Започни запис", systemImage: "mic.fill", action: microphone.start)
                    .disabled(microphone.isStarting)
            }

            if let message = microphone.message {
                Label(message, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.secondary)
            }
        }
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
