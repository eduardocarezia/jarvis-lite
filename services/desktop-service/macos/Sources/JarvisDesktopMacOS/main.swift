// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import AppKit
import Foundation

func handleRpc(_ req: RpcRequestEnvelope) async -> RpcResponseEnvelope {
    let p = req.params ?? [:]
    do {
        switch req.method {
        case "health":
            let perms = PermissionsService.check()
            let res = try encodeToAnyCodable([
                "ok": AnyCodable(true),
                "version": AnyCodable(DESKTOP_HELPER_VERSION),
                "platform": AnyCodable("darwin"),
                "accessibility": AnyCodable(perms.accessibility),
                "screenRecording": AnyCodable(perms.screenRecording),
            ])
            return RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil)

        case "permissions":
            if let openPane = p["openSettings"]?.stringValue, !openPane.isEmpty {
                _ = PermissionsService.openSystemSettings(pane: openPane)
                if p["showDragGuide"]?.boolValue == true {
                    await MainActor.run {
                        DragGuidePanelController.shared.show(pane: openPane)
                    }
                }
            }
            if let resetKind = p["resetKind"]?.stringValue, !resetKind.isEmpty {
                _ = PermissionsService.resetTcc(kind: resetKind)
            }
            let promptAx = p["promptAccessibility"]?.boolValue ?? false
            let promptScr = p["promptScreenRecording"]?.boolValue ?? false
            let payload = PermissionsService.check(promptAccessibility: promptAx, promptScreenRecording: promptScr)
            return RpcResponseEnvelope(id: req.id, ok: true, result: try encodeToAnyCodable(payload), error: nil)

        case "show_drag_guide":
            let pane = p["pane"]?.stringValue ?? "accessibility"
            await MainActor.run {
                DragGuidePanelController.shared.show(pane: pane)
            }
            return RpcResponseEnvelope(id: req.id, ok: true, result: AnyCodable(["shown": true]), error: nil)

        case "hide_drag_guide":
            await MainActor.run {
                DragGuidePanelController.shared.close()
            }
            return RpcResponseEnvelope(id: req.id, ok: true, result: AnyCodable(["shown": false]), error: nil)

        case "list_windows":
            let windows = WindowAndCaptureService.listWindows(
                onScreenOnly: p["onScreenOnly"]?.boolValue ?? false,
                filterPid: p["pid"]?.intValue,
                filterAppName: p["appName"]?.stringValue
            )
            return RpcResponseEnvelope(id: req.id, ok: true, result: try encodeToAnyCodable(windows), error: nil)

        case "launch_app":
            let resDict = try await WindowAndCaptureService.launchApp(
                appName: p["appName"]?.stringValue,
                bundleId: p["bundleId"]?.stringValue,
                appPath: p["appPath"]?.stringValue,
                urlString: p["url"]?.stringValue,
                arguments: p["arguments"]?.stringArrayValue,
                createNewInstance: p["createNewInstance"]?.boolValue ?? false,
                hide: p["hide"]?.boolValue ?? false
            )
            return RpcResponseEnvelope(id: req.id, ok: true, result: AnyCodable(resDict), error: nil)

        case "read_ui_tree":
            let (win, nodes) = try ActionEngine.shared.readUiTree(
                windowId: p["windowId"]?.intValue,
                pid: p["pid"]?.intValue,
                maxNodes: p["maxNodes"]?.intValue ?? 80,
                maxDepth: p["maxDepth"]?.intValue ?? 8
            )
            struct TreeResult: Codable {
                let window: WindowPayload
                let nodes: [UiNodePayload]
            }
            return RpcResponseEnvelope(id: req.id, ok: true, result: try encodeToAnyCodable(TreeResult(window: win, nodes: nodes)), error: nil)

        case "capture_window":
            let cap = try await WindowAndCaptureService.captureWindow(
                windowId: p["windowId"]?.intValue,
                pid: p["pid"]?.intValue,
                maxWidth: p["maxWidth"]?.intValue ?? 1280,
                quality: p["quality"]?.doubleValue ?? 0.68,
                runOcr: p["runOcr"]?.boolValue ?? false
            )
            return RpcResponseEnvelope(id: req.id, ok: true, result: try encodeToAnyCodable(cap), error: nil)

        case "perform_action":
            let action = p["action"]?.stringValue ?? "click"
            let outcome = try await ActionEngine.shared.performAction(
                windowId: p["windowId"]?.intValue,
                pid: p["pid"]?.intValue,
                action: action,
                ref: p["ref"]?.stringValue,
                xNorm: p["xNorm"]?.doubleValue,
                yNorm: p["yNorm"]?.doubleValue,
                text: p["text"]?.stringValue,
                key: p["key"]?.stringValue,
                modifiers: p["modifiers"]?.stringArrayValue,
                scrollDeltaY: p["scrollDeltaY"]?.doubleValue,
                allowLayer4: p["allowLayer4"]?.boolValue ?? false,
                verify: p["verify"]?.boolValue ?? true
            )
            return RpcResponseEnvelope(id: req.id, ok: true, result: try encodeToAnyCodable(outcome), error: nil)

        case "panic_abort":
            ActionEngine.shared.triggerPanic()
            return RpcResponseEnvelope(id: req.id, ok: true, result: AnyCodable(["panicked": true]), error: nil)

        case "panic_clear":
            ActionEngine.shared.clearPanic()
            return RpcResponseEnvelope(id: req.id, ok: true, result: AnyCodable(["panicked": false]), error: nil)

        default:
            throw HelperError("UNKNOWN_METHOD", "Método desconhecido: \(req.method)")
        }
    } catch let err as HelperError {
        return RpcResponseEnvelope(id: req.id, ok: false, result: nil, error: RpcErrorPayload(code: err.code, message: err.message))
    } catch {
        return RpcResponseEnvelope(id: req.id, ok: false, result: nil, error: RpcErrorPayload(code: "INTERNAL", message: error.localizedDescription))
    }
}

// ---- Entrypoint ----

let args = CommandLine.arguments
var socketPath: String?
var ipcToken: String? = ProcessInfo.processInfo.environment["JARVIS_DESKTOP_TOKEN"]
var parentPid: Int32 = 0
var stdioMode = false

var i = 1
while i < args.count {
    switch args[i] {
    case "--socket":
        if i + 1 < args.count { socketPath = args[i + 1]; i += 1 }
    case "--token":
        if i + 1 < args.count { ipcToken = args[i + 1]; i += 1 }
    case "--parent-pid":
        if i + 1 < args.count { parentPid = Int32(args[i + 1]) ?? 0; i += 1 }
    case "--stdio":
        stdioMode = true
    case "--version":
        print("jarvis-desktop-macos \(DESKTOP_HELPER_VERSION)")
        exit(0)
    default:
        break
    }
    i += 1
}

if parentPid > 1 {
    ParentWatchdog.watch(parentPid: parentPid) {
        if let sp = socketPath { unlink(sp) }
        exit(0)
    }
}

if stdioMode || socketPath == nil {
    let decoder = JSONDecoder()
    let encoder = JSONEncoder()
    while let line = readLine(strippingNewline: true) {
        if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
        guard let data = line.data(using: .utf8) else { continue }
        let sem = DispatchSemaphore(value: 0)
        var outResp: RpcResponseEnvelope?
        if let req = try? decoder.decode(RpcRequestEnvelope.self, from: data) {
            Task {
                outResp = await handleRpc(req)
                sem.signal()
            }
            sem.wait()
        } else {
            outResp = RpcResponseEnvelope(id: "parse_error", ok: false, result: nil, error: RpcErrorPayload(code: "INVALID_JSON", message: "Malformed JSON"))
        }
        if let resp = outResp, let json = try? encoder.encode(resp), let s = String(data: json, encoding: .utf8) {
            print(s)
            fflush(stdout)
        }
    }
    exit(0)
} else if let sp = socketPath {
    let server = UnixSocketIpcServer(socketPath: sp, expectedToken: ipcToken, handler: handleRpc)
    do {
        try server.start()
    } catch {
        fputs("jarvis-desktop-macos error: \(error)\n", stderr)
        exit(1)
    }

    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    termSrc.setEventHandler {
        server.stop()
        exit(0)
    }
    termSrc.resume()
    let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    intSrc.setEventHandler {
        server.stop()
        exit(0)
    }
    intSrc.resume()

    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.run()
}
