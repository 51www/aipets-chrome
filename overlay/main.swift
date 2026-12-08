import AppKit
import WebKit

final class PetOverlayApp: NSObject, NSApplicationDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var inputBuffer = Data()

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width: CGFloat = 220
        let height: CGFloat = 236
        let contentRect = NSRect(
            x: screenFrame.maxX - width - 18,
            y: screenFrame.minY + 24,
            width: width,
            height: height
        )

        window = NSWindow(
            contentRect: contentRect,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.level = .floating
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        window.ignoresMouseEvents = false
        window.isMovableByWindowBackground = false

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "pet")

        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
        webView.wantsLayer = true
        webView.setValue(false, forKey: "drawsBackground")
        webView.layer?.backgroundColor = NSColor.clear.cgColor
        webView.autoresizingMask = [.width, .height]
        window.contentView = webView

        let executableDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        let runtimeDir = executableDir.deletingLastPathComponent()

        // 优先加载与 Windows 悬浮窗共用的动画宠物页，找不到时回退到旧版 overlay 页面
        let sharedPage = runtimeDir.appendingPathComponent("pet/pet.html")
        let legacyPage = executableDir.appendingPathComponent("pet-overlay.html")
        let htmlURL = FileManager.default.fileExists(atPath: sharedPage.path) ? sharedPage : legacyPage

        var components = URLComponents(url: htmlURL, resolvingAgainstBaseURL: false)
        components?.query = "float=1"
        let loadURL = components?.url ?? htmlURL
        webView.loadFileURL(loadURL, allowingReadAccessTo: runtimeDir)

        window.orderFrontRegardless()
        startReadingStdin()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    private func startReadingStdin() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                DispatchQueue.main.async {
                    NSApp.terminate(nil)
                }
                return
            }

            DispatchQueue.main.async {
                self?.consume(data)
            }
        }
    }

    private func consume(_ data: Data) {
        inputBuffer.append(data)

        while let newline = inputBuffer.firstIndex(of: 0x0A) {
            let lineData = inputBuffer[..<newline]
            inputBuffer.removeSubrange(0...newline)

            guard
                !lineData.isEmpty,
                let object = try? JSONSerialization.jsonObject(with: Data(lineData)),
                let message = object as? [String: Any]
            else {
                continue
            }

            handleCommand(message)
        }
    }

    private func handleCommand(_ message: [String: Any]) {
        guard let type = message["type"] as? String else { return }

        switch type {
        case "state":
            if let state = message["state"] as? String {
                setPetState(state)
            }
        case "skin":
            if let skin = message["skin"] as? String {
                evaluate("window.setPetSkin(\(jsString(skin)))")
            }
        case "close":
            NSApp.terminate(nil)
        default:
            break
        }
    }

    private func setPetState(_ state: String) {
        evaluate("window.setPetState(\(jsString(state)))")
    }

    private func evaluate(_ script: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(script)
        }
    }

    private func jsString(_ value: String) -> String {
        guard
            let data = try? JSONSerialization.data(withJSONObject: [value]),
            let json = String(data: data, encoding: .utf8)
        else {
            return "\"idle\""
        }
        return String(json.dropFirst().dropLast())
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard
            let body = message.body as? [String: Any],
            let action = body["action"] as? String
        else {
            return
        }

        switch action {
        case "close":
            NSApp.terminate(nil)
        case "drag":
            guard
                let dx = body["dx"] as? Double,
                let dy = body["dy"] as? Double
            else {
                return
            }

            var frame = window.frame
            frame.origin.x += CGFloat(dx)
            frame.origin.y -= CGFloat(dy)
            window.setFrame(frame, display: true)
        default:
            break
        }
    }
}

let app = NSApplication.shared
let delegate = PetOverlayApp()
app.delegate = delegate
app.run()
