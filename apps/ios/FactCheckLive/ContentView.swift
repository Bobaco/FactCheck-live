import SwiftUI

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var microphone = MicrophoneCapture()
#if DEBUG
    @State private var showingSettings = false
    @State private var viewModel = FixtureCheckViewModel()
    @State private var runID: UUID?
#endif

    var body: some View {
        NavigationStack {
            Form {
                microphoneSection
#if DEBUG
                let transcript = microphone.transcript
                let listening = microphone.isRecording && (microphone.receivedBytes ?? 0) > 0
                if listening || !transcript.isEmpty {
                    Section {
                        if transcript.isEmpty {
                            Text("Говори на български. Текстът ще се появи тук.")
                                .foregroundStyle(.secondary)
                        }
                        if !transcript.confirmed.isEmpty {
                            Text(transcript.confirmed).textSelection(.enabled)
                        }
                        if !transcript.draft.isEmpty {
                            Text(transcript.draft).foregroundStyle(.secondary)
                        }
                    } header: {
                        Text("Разпознат текст")
                    } footer: {
                        if microphone.savesTranscript {
                            Text("Mac запазва само потвърдения текст.")
                        } else {
                            Text("Текстът не се запазва. Виждаш го само тук.")
                        }
                    }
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
            .sheet(isPresented: $showingSettings) { debugSettings }
#endif
        }
        .task {
            await microphone.monitorInterruptions()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && microphone.isRecording) {
                microphone.interrupt()
            }
        }
        .onDisappear(perform: microphone.stop)
#if DEBUG
        .task(id: runID) {
            guard runID != nil else { return }
            defer { runID = nil }
            await viewModel.run(address: DevelopmentBackend.defaultAddress)
        }
#endif
    }

    private var microphoneSection: some View {
        Section("Микрофон") {
            if microphone.isStarting {
                ProgressView("Подготовка на микрофона…")
            } else if microphone.isFinishing {
                ProgressView("Изчакване на последните думи…")
            } else if microphone.isRecording {
                Button("Спри записа", systemImage: "stop.fill", action: microphone.finish)
#if DEBUG
                if microphone.receivedBytes == 0 {
                    ProgressView("Свързване с Mac…")
                } else {
                    Label("Разпознаване на реч", systemImage: "waveform")
                }
#endif
                ProgressView("Ниво на микрофона", value: microphone.level)
            } else {
#if DEBUG
                Button("Започни запис", systemImage: "mic.fill", action: microphone.start)
                Text("Mac изпраща звука до Azure Speech и при включена база данни запазва разпознатия текст. При включено извличане на твърдения текстът се изпраща до OpenAI. Използвай доверена Wi-Fi мрежа.")
                    .foregroundStyle(.secondary)
#else
                Button("Тествай микрофона", systemImage: "mic.fill", action: microphone.start)
                Text("Тест на микрофона без разпознаване и запазване на звук.")
                    .foregroundStyle(.secondary)
#endif
            }

            if let message = microphone.message {
                Label(message, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.secondary)
            }
        }
    }

#if DEBUG
    private var debugSettings: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Локален бекенд", value: DevelopmentBackend.defaultAddress)
                } footer: {
                    Text("Използвай само доверена Wi-Fi мрежа. Връзката до Mac не е криптирана.")
                }

                Section("Тестов транскрипт") {
                    Button("Пусни тестова проверка", systemImage: "play.fill", action: startCheck)
                        .disabled(runID != nil || DevelopmentBackend.defaultAddress.isEmpty)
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
