import SwiftUI

struct ContentView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var microphone = MicrophoneCapture()
#if DEBUG
    @State private var retry = 0

    private struct Poll: Equatable {
        let sessionID: UUID?
        let recording: Bool
        let retry: Int
    }

    private var poll: Poll {
        Poll(sessionID: scenePhase == .active ? microphone.results?.id : nil,
             recording: microphone.isRecording || microphone.isFinishing, retry: retry)
    }

    @State private var showingSettings = false
    private enum Connection { case idle, checking, connected, failed }
    @State private var connection = Connection.idle
#endif

    var body: some View {
        NavigationStack {
            Form {
                microphoneSection
#if DEBUG
                if let results = microphone.results {
                    LiveResultsSection(results: results, recording: poll.recording) { retry += 1 }
                }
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
                        if microphone.results != nil {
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
#if DEBUG
        .task(id: poll) {
            guard scenePhase == .active, let results = microphone.results else { return }
            await results.poll(recording: poll.recording)
        }
#endif
        .task {
            await microphone.monitorInterruptions()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && microphone.isRecording) {
                microphone.interrupt()
            }
        }
        .onDisappear(perform: microphone.stop)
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

                Section {
                    Button("Провери връзката", systemImage: "network") { connection = .checking }
                        .disabled(connection == .checking || DevelopmentBackend.defaultAddress.isEmpty)
                    switch connection {
                    case .idle:
                        EmptyView()
                    case .checking:
                        ProgressView("Свързване…")
                    case .connected:
                        Label("Бекендът отговаря.", systemImage: "checkmark.circle")
                    case .failed:
                        Label("Бекендът не отговаря. Провери адреса и Wi-Fi мрежата.", systemImage: "exclamationmark.triangle")
                    }
                }
            }
            .task(id: connection) {
                guard connection == .checking else { return }
                do {
                    try await DevelopmentBackend.checkConnection()
                    connection = .connected
                } catch {
                    connection = Task.isCancelled ? .idle : .failed
                }
            }
            .navigationTitle("Настройки за тестове")
            .toolbar {
                Button("Готово") { showingSettings = false }
            }
        }
    }
#endif
}

#Preview {
    ContentView()
}
