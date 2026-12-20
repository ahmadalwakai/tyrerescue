import SwiftUI

struct SettingsView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(AudioPlayer.self) private var player

    private let rates: [Double] = [0.75, 1.0, 1.25, 1.5, 2.0]

    var body: some View {
        @Bindable var settings = settings
        NavigationStack {
            Form {
                Section("التلاوة") {
                    Picker("القارئ", selection: $settings.reciterID) {
                        ForEach(Reciters.all) { reciter in
                            Text(reciter.arabicName).tag(reciter.id)
                        }
                    }
                    Picker("سرعة التلاوة", selection: $settings.playbackRate) {
                        ForEach(rates, id: \.self) { rate in
                            Text(rateLabel(rate)).tag(rate)
                        }
                    }
                    Toggle("تشغيل متواصل للآيات", isOn: $settings.continuousPlay)
                }

                Section("العرض") {
                    Picker("السمة", selection: $settings.theme) {
                        ForEach(ReadingTheme.allCases) { Text($0.label).tag($0) }
                    }
                    Picker("الترجمة والتفسير", selection: $settings.translation) {
                        ForEach(TranslationMode.allCases) { Text($0.label).tag($0) }
                    }
                    VStack(alignment: .leading) {
                        Text("حجم الخط: \(Int(settings.fontScale * 100))٪")
                            .font(.caption).foregroundStyle(.secondary)
                        Slider(value: $settings.fontScale, in: 0.8...1.8, step: 0.1)
                        Text(QuranLibrary.shared.basmala)
                            .font(.custom(FontLoader.arabic,
                                          size: settings.arabicFontSize, relativeTo: .body))
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.top, 4)
                    }
                    Toggle("إبقاء الشاشة مضاءة", isOn: $settings.keepAwake)
                }

                Section("المصادر والتراخيص") {
                    LabeledContent("النص", value: "مصحف تنزيل (رسم عثماني)")
                    LabeledContent("الترجمة", value: "Pickthall (ملكية عامة)")
                    LabeledContent("التفسير", value: "تفسير الجلالين (ملكية عامة)")
                    LabeledContent("التلاوة", value: "alquran.cloud · everyayah.com")
                    LabeledContent("الخط", value: "Amiri Quran (OFL 1.1)")
                }

                Section {
                    LabeledContent("الإصدار", value: appVersion)
                } footer: {
                    Text("تطبيق للقراءة والاستماع والتصفح — دون تتبّع ودون حسابات.")
                }
            }
            .navigationTitle("الإعدادات")
            .onChange(of: settings.playbackRate) { _, _ in player.syncRate() }
        }
    }

    private func rateLabel(_ rate: Double) -> String {
        switch rate {
        case 0.75: return "×٠٫٧٥"
        case 1.0:  return "عادية"
        case 1.25: return "×١٫٢٥"
        case 1.5:  return "×١٫٥"
        case 2.0:  return "×٢٫٠"
        default:   return "×\(rate)"
        }
    }

    private var appVersion: String {
        let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let b = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(v) (\(b))"
    }
}
