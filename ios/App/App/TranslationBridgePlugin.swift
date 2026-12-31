import Foundation
import Capacitor
import Translation

/**
 * Native on-device translation bridge (issue #44 device QA, Option A).
 *
 * The in-WebView LLM path is memory-bound on WKWebView (the 462 MB model
 * process gets jetsam-killed). Apple's on-device Translation framework
 * (iOS 26) provides system translation with zero download; this plugin
 * exposes it to the JS layer over the standard Capacitor bridge.
 */
@objc(TranslationBridgePlugin)
public class TranslationBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TranslationBridgePlugin"
    public let jsName = "TranslationBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "translate", returnType: CAPPluginReturnPromise),
    ]

    @objc func isSupported(_ call: CAPPluginCall) {
        if #available(iOS 26.0, *) {
            call.resolve(["supported": true])
        } else {
            call.resolve(["supported": false])
        }
    }

    @objc func translate(_ call: CAPPluginCall) {
        guard #available(iOS 26.0, *) else {
            call.reject("Translation framework unavailable on this OS version")
            return
        }
        let text = call.getString("text") ?? ""
        let source = call.getString("from") ?? "de"
        let target = call.getString("to") ?? "vi"
        guard !text.isEmpty else {
            call.resolve(["text": ""])
            return
        }
        Task { @MainActor in
            do {
                let config = TranslationSession.Configuration(
                    source: Locale.Language(identifier: source),
                    target: Locale.Language(identifier: target)
                )
                let session = try await TranslationSession(installedSource: config.source!, target: config.target!)
                let response = try await session.translate(text)
                call.resolve(["text": response.targetText])
            } catch {
                call.reject("translation failed: \(error.localizedDescription)")
            }
        }
    }
}
