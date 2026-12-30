import SwiftUI

struct LiveResultsSection: View {
    let results: LiveResults
    let recording: Bool
    let retry: () -> Void

    var body: some View {
        Section("Проверка на факти") {
            if results.refreshFailed {
                Label("Резултатите не се обновяват. Провери връзката с Mac.", systemImage: "wifi.exclamationmark")
                if !recording {
                    Button("Опитай отново", systemImage: "arrow.clockwise", action: retry)
                }
            }
            if let snapshot = results.snapshot {
                if snapshot.disabledSegments > 0 {
                    Label("Извличането на твърдения е изключено за част или за целия запис.",
                          systemImage: "pause.circle")
                }
                if snapshot.failedExtractions > 0 {
                    Label("Част от текста не можа да се обработи.", systemImage: "exclamationmark.triangle")
                }
                if !results.refreshFailed {
                    if snapshot.pendingExtractions > 0 {
                        ProgressView("Извличане на твърдения…")
                    } else if snapshot.claims.isEmpty && snapshot.disabledSegments == 0 && snapshot.failedExtractions == 0 {
                        Text(!results.finished ? "Очаквам твърдения за проверка…" : "Не са открити твърдения за проверка.")
                            .foregroundStyle(.secondary)
                    }
                }
                ForEach(snapshot.claims.reversed()) { claim in
                    ClaimCard(claim: claim)
                }
            } else if !results.refreshFailed {
                ProgressView("Зареждане на резултатите…")
            }
        }
    }
}

private struct ClaimCard: View {
    let claim: ResultSnapshot.Claim

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            assessment.font(.headline)
            Text(verbatim: "„\(claim.quote)“").textSelection(.enabled)
            explanation.foregroundStyle(.secondary)
            if let statistic = claim.statistic, statistic.isSupported {
                comparison(statistic)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private var assessment: some View {
        switch claim.outcome {
        case .pending:
            Label("Проверява се…", systemImage: "clock")
        case .failed:
            Label("Техническа грешка при проверката", systemImage: "exclamationmark.triangle")
        case .supported:
            Label("Подкрепено", systemImage: "checkmark.circle").foregroundStyle(.green)
        case .rounded:
            Label("Съвпада след закръгляне", systemImage: "checkmark.circle").foregroundStyle(.green)
        case .close:
            Label("Близко до официалната стойност", systemImage: "checkmark.circle").foregroundStyle(.green)
        case .refuted:
            Label("Опровергано", systemImage: "xmark.circle").foregroundStyle(.red)
        case .reference:
            Label("Само за справка", systemImage: "info.circle")
        case .insufficient:
            Label("Недостатъчно доказателства", systemImage: "questionmark.circle")
        }
    }

    @ViewBuilder private var explanation: some View {
        switch claim.reason {
        case "missing_country": Text("Не е посочена държава. Показваме данните за България за справка.")
        case "uncertain_wording": Text("Формулировката е неясна.")
        case "approximate_difference": Text("Посочена е приблизителна стойност. Няма категорична оценка.")
        case "flagged_value": Text("Методологична бележка не позволява категорична оценка.")
        case "missing_value": Text("Няма публикувана стойност за този период.")
        case "no_exact_statistic": Text("Не е установен еднозначен показател, период или стойност.")
        case "unsupported_route": Text("Този вид твърдение още не се проверява автоматично.")
        default: EmptyView()
        }
    }

    @ViewBuilder private func comparison(_ statistic: ResultSnapshot.Statistic) -> some View {
        let rate = statistic.unit == .percent
        let year = String(statistic.year)
        if rate {
            Text("Безработица през \(year) г.")
        } else {
            Text("Население към 1 януари \(year) г.")
        }
        if statistic.normalizedYear {
            Text("Годината е възстановена от разпознатия текст.").font(.footnote)
        }
        LabeledContent("В твърдението", value: number(statistic.value, rate: rate))
        if let evidence = claim.evidence, let url = evidence.source {
            if let value = evidence.value {
                LabeledContent("Евростат · България", value: number(value, rate: rate))
                if let difference = claim.difference, difference > 0 {
                    LabeledContent("Разлика", value: number(difference, rate: rate, difference: true))
                }
            }
            if let flags = evidence.observationFlags {
                if flags.contains("b") {
                    Text("Прекъсване на статистическия ред. Данните за различни години може да не са съпоставими.")
                        .font(.footnote)
                }
                if flags != "b" { Text("Бележка на Евростат — \(flags)").font(.footnote) }
            }
            Link(destination: url) {
                Label("Източник · Евростат", systemImage: "arrow.up.right.square")
            }
            .buttonStyle(.borderless)
        }
    }

    private func number(_ value: Double, rate: Bool, difference: Bool = false) -> String {
        let text = value.formatted(.number.locale(Locale(identifier: "bg_BG")).precision(.fractionLength(0...6)))
        if rate { return text + (difference ? " пр. п." : "%") }
        return text + (value == 1 ? " човек" : " души")
    }
}
