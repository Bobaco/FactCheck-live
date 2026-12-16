import SwiftUI

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var microphone = MicrophoneCapture()
#if DEBUG
    @AppStorage("fixtureBackendAddress") private var backendAddress = "http://localhost:3000"
    @State private var audioToken = ""
    @State private var streamToMac = false
    @State private var transcribe = false
    @State private var showingSettings = false
    @State private var viewModel = FixtureCheckViewModel()
    @State private var runID: UUID?
#endif

    var body: some View {
        NavigationStack {
            Form {
                microphoneSection
#if DEBUG
                if !microphone.transcript.confirmed.isEmpty || !microphone.transcript.draft.isEmpty {
                    Section("Разпознат текст") {
                        if !microphone.transcript.confirmed.isEmpty {
                            Text(microphone.transcript.confirmed).textSelection(.enabled)
                        }
                        if !microphone.transcript.draft.isEmpty {
                            Text(microphone.transcript.draft).foregroundStyle(.secondary)
                        }
                    }
                } else if streamToMac, !transcribe, let bytes = microphone.receivedBytes {
                    LabeledContent("Бекендът получи", value: "\(bytes) байта")
                }
#endif
            }
            .navigationTitle("FactCheck Live")
#if DEBUG
            .toolbar {
                Button("Настройки за тестове", systemImage: "gearshape") {
                    showingSettings = true
                }
                .disabled(microphone.isStarting || microphone.isRecording || microphone.isFinishing)
            }
            .sheet(isPresented: $showingSettings) {
                debugSettings.interactiveDismissDisabled(invalidStreamSettings)
            }
#endif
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
            if microphone.isFinishing {
                ProgressView("Изчакване на последните думи…")
            } else if microphone.isRecording {
                Button("Спри записа", systemImage: "stop.fill", action: microphone.finish)
                Label(microphone.receivedBytes == nil ? "Записва се" : "Предаване към Mac", systemImage: "mic.fill")
                ProgressView("Ниво на микрофона", value: microphone.level)
            } else {
                Button("Започни запис", systemImage: "mic.fill", action: startRecording)
                    .disabled(microphone.isStarting)
#if DEBUG
                if streamToMac && transcribe {
                    Text("Звукът ще се изпрати през Mac до Azure Speech. Текстът остава до следващия запис.")
                        .foregroundStyle(.secondary)
                } else if streamToMac {
                    Text("Звукът ще се изпрати до \(backendAddress) без съхранение.")
                        .foregroundStyle(.secondary)
                } else {
                    Text("Тест на микрофона. Звукът остава на устройството и не се запазва.")
                        .foregroundStyle(.secondary)
                }
#endif
            }

            if let message = microphone.message {
                Label(message, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func startRecording() {
#if DEBUG
        if streamToMac {
            microphone.startStreaming(address: backendAddress, token: audioToken, transcribe: transcribe)
            return
        }
#endif
        microphone.start()
    }

#if DEBUG
    private var invalidStreamSettings: Bool {
        streamToMac && AudioStreamClient(address: backendAddress, token: audioToken) == nil
    }

    private var debugSettings: some View {
        NavigationStack {
            Form {
                Section("Локален бекенд") {
                    TextField("Адрес на бекенда", text: $backendAddress, prompt: Text("http://my-mac.local:3000"))
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .disabled(runID != nil || microphone.isStarting || microphone.isRecording)
                }

                Section {
                    Toggle("Предавай звук към Mac", isOn: $streamToMac)
                    if streamToMac {
                        Toggle("Azure Speech · български", isOn: $transcribe)
                        if transcribe {
                            Text("Azure обработва звука в облака. Услугата може да се таксува.")
                        }
                        SecureField("Временен ключ за звук", text: $audioToken)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        if invalidStreamSettings {
                            Text("Въведи локален адрес и 32-знаковия ключ от бекенда или изключи предаването.")
                        }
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
            }
            .navigationTitle("Настройки за тестове")
            .toolbar {
                Button("Готово") { showingSettings = false }
                    .disabled(invalidStreamSettings)
            }
        }
    }

    private func startCheck() {
        runID = UUID()
    }
#endif
}

#Preview {
    ContentView()
}
