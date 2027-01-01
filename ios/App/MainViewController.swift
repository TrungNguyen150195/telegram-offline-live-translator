import UIKit
import Capacitor

/// Registers app-local Capacitor plugins at bridge load (Capacitor 8 hook).
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(TranslationBridgePlugin())
        bridge?.registerPluginInstance(LlamaCppPlugin()) // #49: native llama.cpp runtime
    }
}
