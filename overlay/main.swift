import AppKit
import WebKit

final class PetOverlayApp: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var inputBuffer = Data()
    private var cursorTimer: Timer?
    private var heartbeatTimer: Timer?
    // 桥在窗口还没加载完就会推 HUD，先存下来，等 didFinish 再补一次
    private var pendingHudJSON: String?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        // 多屏拔插后 NSScreen.main 可能指向已断开的那块屏，宠物会被摆到屏幕外。
        // 以鼠标所在屏为准，再把窗口夹回可见区域。
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main ?? NSScreen.screens.first
        let screenFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let overlayConfig = readOverlayConfig()
        let startSize = petSizePercent(overlayConfig["petSize"])
        let startMotion = overlayConfig["petMotion"] as? String ?? "normal"
        let startSkin = overlayConfig["petSkin"] as? String ?? "default"
        let scale = startSize / 100
        let width: CGFloat = 220 * scale
        let height: CGFloat = 236 * scale
        let originX = min(max(screenFrame.minX + 18, screenFrame.maxX - width - 18), screenFrame.maxX - width - 8)
        let originY = min(max(screenFrame.minY + 24, screenFrame.minY + 8), screenFrame.maxY - height - 8)
        let contentRect = NSRect(
            x: originX,
            y: originY,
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
        webView.navigationDelegate = self
        window.contentView = webView

        let executableDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        let runtimeDir = executableDir.deletingLastPathComponent()

        // 优先加载与 Windows 悬浮窗共用的动画宠物页，找不到时回退到旧版 overlay 页面
        let sharedPage = runtimeDir.appendingPathComponent("pet/pet.html")
        let legacyPage = executableDir.appendingPathComponent("pet-overlay.html")
        let htmlURL = FileManager.default.fileExists(atPath: sharedPage.path) ? sharedPage : legacyPage

        var components = URLComponents(url: htmlURL, resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "float", value: "1"),
            URLQueryItem(name: "size", value: String(Int(startSize))),
            URLQueryItem(name: "motion", value: startMotion),
            URLQueryItem(name: "skin", value: startSkin)
        ]
        let loadURL = components?.url ?? htmlURL
        webView.loadFileURL(loadURL, allowingReadAccessTo: runtimeDir)

        window.orderFrontRegardless()
        startReadingStdin()
        startCursorWatch()
        startHeartbeat()
    }

    /* 外观配置由本机桥写入，启动时读取 */
    private func readOverlayConfig() -> [String: Any] {
        let path = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".aipets/overlay-config.json")
        guard
            let data = try? Data(contentsOf: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return [:]
        }
        return object
    }

    /* 全局光标：每 100ms 把窗口内坐标推给宠物页，用于眼球跟随 */
    private func startCursorWatch() {
        cursorTimer?.invalidate()
        cursorTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            self?.pushCursor()
        }
    }

    private func pushCursor() {
        guard let window = window, window.isVisible, let contentView = window.contentView else { return }
        let inWindow = window.convertPoint(fromScreen: NSEvent.mouseLocation)
        let local = contentView.convert(inWindow, from: nil)
        let x = local.x
        let y = window.frame.height - local.y
        evaluate("window.setPetLook && window.setPetLook(\(Double(x)), \(Double(y)))")
    }

    /* 尺寸是百分比连续值（100 = 一期大小，最大 300）；兼容旧的三档字符串 */
    private func petSizePercent(_ value: Any?) -> CGFloat {
        if let number = value as? NSNumber {
            return clampPetSize(CGFloat(truncating: number))
        }
        if let text = value as? String {
            switch text {
            case "small": return 100
            case "medium": return 115
            case "large": return 130
            default: return clampPetSize(CGFloat(Double(text) ?? 100))
            }
        }
        return 100
    }

    private func clampPetSize(_ value: CGFloat) -> CGFloat {
        return min(300, max(100, (value / 5).rounded() * 5))
    }

    /* 尺寸切换：保持右上角不动，窗口等比放大 */
    private func setPetSize(_ percent: CGFloat) {
        let scale = clampPetSize(percent) / 100
        var frame = window.frame
        let anchorX = frame.maxX
        let anchorY = frame.maxY
        let width = 220 * scale
        let height = 236 * scale
        frame.size = NSSize(width: width, height: height)
        frame.origin = NSPoint(x: anchorX - width, y: anchorY - height)
        window.setFrame(frame, display: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    /* 心跳：本机桥据此判断宠物是否已在运行，避免重复拉起第二个实例 */
    private func startHeartbeat() {
        writeHeartbeat()
        heartbeatTimer?.invalidate()
        heartbeatTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            self?.writeHeartbeat()
        }
    }

    private func writeHeartbeat() {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".aipets/overlay-alive.json")
        let payload: [String: Any] = [
            "pid": ProcessInfo.processInfo.processIdentifier,
            "ts": Int64(Date().timeIntervalSince1970 * 1000)
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }

    private func stopHeartbeat() {
        heartbeatTimer?.invalidate()
        heartbeatTimer = nil
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".aipets/overlay-alive.json")
        try? FileManager.default.removeItem(at: url)
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopHeartbeat()
    }

    private func startReadingStdin() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                // 本机桥会随扩展休眠而退出，但悬浮宠物要继续显示。
                // stdin 关闭只代表桥不在了，不代表用户关掉了宠物。
                handle.readabilityHandler = nil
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
                setPetState(
                    state,
                    label: message["label"] as? String ?? "",
                    progress: message["progress"] as? Double,
                    prop: message["prop"] as? String ?? ""
                )
            }
        case "skin":
            if let skin = message["skin"] as? String {
                evaluate("window.setPetConfig && window.setPetConfig({skin: \(jsString(skin))})")
            }
        case "hud":
            guard
                let hud = message["hud"],
                JSONSerialization.isValidJSONObject(hud),
                let data = try? JSONSerialization.data(withJSONObject: hud),
                let json = String(data: data, encoding: .utf8)
            else {
                return
            }
            pendingHudJSON = json
            evaluate("window.setToolHud && window.setToolHud(\(json))")
        case "close":
            NSApp.terminate(nil)
        default:
            break
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let json = pendingHudJSON else { return }
        webView.evaluateJavaScript("window.setToolHud && window.setToolHud(\(json))")
    }

    private func setPetState(_ state: String, label: String = "", progress: Double? = nil, prop: String = "") {
        var options = "label: \(jsString(label))"
        if let progress {
            options += ", progress: \(progress)"
        }
        if !prop.isEmpty {
            options += ", prop: \(jsString(prop))"
        }
        evaluate("window.setPetState && window.setPetState(\(jsString(state)), {\(options)})")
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
        case "size":
            setPetSize(petSizePercent(body["size"]))
        case "config":
            let config = body["config"] as? [String: Any] ?? [:]
            let size = petSizePercent(config["petSize"])
            let motion = config["petMotion"] as? String ?? "normal"
            let skin = config["petSkin"] as? String ?? "default"
            evaluate("window.setPetConfig && window.setPetConfig({size: \(Int(size)), motion: \(jsString(motion)), skin: \(jsString(skin))})")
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
