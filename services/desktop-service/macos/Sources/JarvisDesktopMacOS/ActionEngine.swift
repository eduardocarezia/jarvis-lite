// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation

public final class ActionEngine {
    public static let shared = ActionEngine()

    private let lock = NSLock()
    private var panicked = false
    private var cachedNodes: [String: (pid: pid_t, element: AXUIElement, bounds: CGRect)] = [:]

    public func triggerPanic() {
        lock.lock()
        panicked = true
        lock.unlock()
    }

    public func clearPanic() {
        lock.lock()
        panicked = false
        lock.unlock()
    }

    public func isPanicked() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return panicked
    }

    private func ensureNotHardBlocked(pid: pid_t) throws {
        if let app = NSRunningApplication(processIdentifier: pid) {
            let bid = (app.bundleIdentifier ?? "").lowercased()
            let name = (app.localizedName ?? "").lowercased()
            if HARD_DENIED_BUNDLE_IDS.contains(bid) || HARD_DENIED_BUNDLE_IDS.contains(name) {
                throw HelperError(
                    "APP_HARD_BLOCKED",
                    "Aplicativo protegido (\(app.localizedName ?? bid)) bloqueado pela política de segurança do Jarvis."
                )
            }
        }
    }

    /// Enable AXManualAccessibility first (safe for Electron/Chromium) before touching the tree (GAP-06).
    private func prepareAppElement(pid: pid_t) -> AXUIElement {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 1.5)
        _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        return appEl
    }

    private func resolveWindowAxElement(appEl: AXUIElement, titleHint: String) -> AXUIElement {
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement], !wins.isEmpty {
            if !titleHint.isEmpty {
                for w in wins {
                    if let t = copyString(w, kAXTitleAttribute as CFString), t == titleHint {
                        return w
                    }
                }
            }
            return wins[0]
        }
        return appEl
    }

    private func copyString(_ el: AXUIElement, _ attr: CFString) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &ref) == .success, let s = ref as? String else { return nil }
        return s
    }

    private func copyRect(_ el: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posVal = posRef, let sizeVal = sizeRef,
              CFGetTypeID(posVal) == AXValueGetTypeID(),
              CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        AXValueGetValue(unsafeDowncast(posVal, to: AXValue.self), .cgPoint, &pt)
        AXValueGetValue(unsafeDowncast(sizeVal, to: AXValue.self), .cgSize, &sz)
        guard sz.width > 0, sz.height > 0 else { return nil }
        return CGRect(origin: pt, size: sz)
    }

    private func copyActions(_ el: AXUIElement) -> [String] {
        var namesRef: CFArray?
        guard AXUIElementCopyActionNames(el, &namesRef) == .success,
              let names = namesRef as? [String] else {
            return []
        }
        return names
    }

    /// Reads a compact, token-efficient UI tree (collapsing empty AXGroups, batching attributes — GAP-13/GAP-18).
    public func readUiTree(
        windowId: Int?,
        pid: Int?,
        maxNodes: Int = 80,
        maxDepth: Int = 8
    ) throws -> (window: WindowPayload, nodes: [UiNodePayload]) {
        guard AXIsProcessTrusted() else {
            throw HelperError("PERMISSION_DENIED", "Permissão de Acessibilidade necessária no macOS.")
        }
        guard let win = WindowAndCaptureService.findWindow(windowId: windowId, pid: pid) else {
            throw HelperError("WINDOW_NOT_FOUND", "Janela alvo não encontrada.")
        }
        let targetPid = pid_t(win.pid)
        try ensureNotHardBlocked(pid: targetPid)

        let appEl = prepareAppElement(pid: targetPid)
        let root = resolveWindowAxElement(appEl: appEl, titleHint: win.title)

        let winRect = CGRect(x: win.bounds.x, y: win.bounds.y, width: win.bounds.width, height: win.bounds.height)
        var queue: [(AXUIElement, Int)] = [(root, 0)]
        var nodes: [UiNodePayload] = []
        var newCache: [String: (pid: pid_t, element: AXUIElement, bounds: CGRect)] = [:]
        var idx = 0
        let limit = min(max(maxNodes, 10), 160)
        let depthLimit = min(max(maxDepth, 2), 14)

        let interactiveRoles: Set<String> = [
            "AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
            "AXPopUpButton", "AXComboBox", "AXLink", "AXMenuItem", "AXMenuButton",
            "AXTab", "AXSlider", "AXSearchField", "AXStaticText", "AXRow", "AXCell",
        ]

        let batchAttrs: CFArray = [
            kAXRoleAttribute as CFString,
            kAXTitleAttribute as CFString,
            kAXDescriptionAttribute as CFString,
            kAXValueAttribute as CFString,
            kAXEnabledAttribute as CFString,
        ] as CFArray

        while idx < queue.count && nodes.count < limit {
            let (el, depth) = queue[idx]
            idx += 1

            var valuesRef: CFArray?
            var role = ""
            var title = ""
            var desc = ""
            var valueStr: String?
            var enabled = true

            if AXUIElementCopyMultipleAttributeValues(el, batchAttrs, [], &valuesRef) == .success,
               let vals = valuesRef as? [Any], vals.count >= 5 {
                role = (vals[0] as? String) ?? ""
                title = (vals[1] as? String) ?? ""
                desc = (vals[2] as? String) ?? ""
                if let vs = vals[3] as? String, !vs.isEmpty {
                    valueStr = String(vs.prefix(120))
                }
                if let en = vals[4] as? NSNumber {
                    enabled = en.boolValue
                }
            }

            let label = !title.isEmpty ? title : desc
            let actions = copyActions(el)
            let isUseful = interactiveRoles.contains(role) || !actions.isEmpty

            if isUseful && (!label.isEmpty || valueStr != nil || role == "AXTextField" || role == "AXTextArea") {
                if let r = copyRect(el), winRect.width > 1, winRect.height > 1 {
                    let ref = "u\(nodes.count + 1)"
                    let norm = RectPayload(
                        x: max(0.0, min(1.0, Double((r.origin.x - winRect.origin.x) / winRect.width))),
                        y: max(0.0, min(1.0, Double((r.origin.y - winRect.origin.y) / winRect.height))),
                        width: max(0.0, min(1.0, Double(r.width / winRect.width))),
                        height: max(0.0, min(1.0, Double(r.height / winRect.height)))
                    )
                    nodes.append(
                        UiNodePayload(
                            ref: ref,
                            role: role,
                            name: String(label.prefix(100)),
                            value: valueStr,
                            enabled: enabled,
                            boundsNorm: norm,
                            actions: actions.prefix(4).map { $0 }
                        )
                    )
                    newCache[ref] = (pid: targetPid, element: el, bounds: r)
                }
            }

            if depth < depthLimit {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    // Collapse empty AXGroup containers without burning depth
                    let nextDepth = (role == "AXGroup" && label.isEmpty) ? depth : depth + 1
                    for child in children.prefix(60) {
                        queue.append((child, nextDepth))
                    }
                }
            }
        }

        lock.lock()
        for (k, v) in newCache {
            cachedNodes[k] = v
        }
        lock.unlock()

        return (win, nodes)
    }

    public func performAction(
        windowId: Int?,
        pid: Int?,
        action: String,
        ref: String?,
        xNorm: Double?,
        yNorm: Double?,
        text: String?,
        key: String?,
        modifiers: [String]?,
        scrollDeltaY: Double?,
        allowLayer4: Bool,
        verify: Bool
    ) async throws -> ActionOutcomePayload {
        let start = Date()
        if isPanicked() {
            throw HelperError("PANIC_ACTIVE", "Automação pausada pelo botão Parar Tudo.")
        }
        guard AXIsProcessTrusted() else {
            throw HelperError("PERMISSION_DENIED", "Permissão de Acessibilidade necessária no macOS.")
        }
        guard let win = WindowAndCaptureService.findWindow(windowId: windowId, pid: pid) else {
            throw HelperError("WINDOW_NOT_FOUND", "Janela alvo não encontrada.")
        }
        let targetPid = pid_t(win.pid)
        try ensureNotHardBlocked(pid: targetPid)

        let beforeHash: UInt64? = verify ? await WindowAndCaptureService.captureQuickHash(windowId: Int(win.windowId), pid: win.pid) : nil

        // Resolve target point (in global Quartz screen points)
        var targetPoint: CGPoint?
        var resolvedElement: AXUIElement?
        var outXNorm = xNorm
        var outYNorm = yNorm

        if let rKey = ref, !rKey.isEmpty {
            let cached = lock.withLock { cachedNodes[rKey] }
            if let entry = cached, entry.pid == targetPid {
                resolvedElement = entry.element
                targetPoint = CGPoint(x: entry.bounds.midX, y: entry.bounds.midY)
                if win.bounds.width > 1 && win.bounds.height > 1 {
                    outXNorm = max(0, min(1, (Double(entry.bounds.midX) - win.bounds.x) / win.bounds.width))
                    outYNorm = max(0, min(1, (Double(entry.bounds.midY) - win.bounds.y) / win.bounds.height))
                }
            }
        }

        if targetPoint == nil, let xn = xNorm, let yn = yNorm {
            let gx = win.bounds.x + max(0.0, min(1.0, xn)) * win.bounds.width
            let gy = win.bounds.y + max(0.0, min(1.0, yn)) * win.bounds.height
            targetPoint = CGPoint(x: gx, y: gy)
        }

        // ---- LAYER 1: Semantic AXUIElement off-focus ----
        if let el = resolvedElement {
            if action == "click" {
                let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
                if err == .success {
                    let verified = await verifyVisualDelta(beforeHash: beforeHash, windowId: Int(win.windowId), pid: win.pid, verify: verify)
                    if verified || !verify {
                        return makeOutcome(ok: true, layer: "accessibility", verified: verified, requiresLayer4: false, reason: nil, xNorm: outXNorm, yNorm: outYNorm, start: start)
                    }
                }
            } else if action == "type", let txt = text {
                let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, txt as CFTypeRef)
                if err == .success {
                    return makeOutcome(ok: true, layer: "accessibility", verified: true, requiresLayer4: false, reason: nil, xNorm: outXNorm, yNorm: outYNorm, start: start)
                }
            }
        }

        // ---- LAYER 2: Off-focus CGEvent.postToPid ----
        if !allowLayer4 {
            let posted = try executeOffFocusPostToPid(
                pid: targetPid,
                action: action,
                point: targetPoint,
                text: text,
                key: key,
                modifiers: modifiers ?? [],
                scrollDeltaY: scrollDeltaY ?? -120
            )
            if posted {
                let verified = await verifyVisualDelta(beforeHash: beforeHash, windowId: Int(win.windowId), pid: win.pid, verify: verify)
                if verified || !verify {
                    return makeOutcome(ok: true, layer: "ocr_vision", verified: verified, requiresLayer4: false, reason: nil, xNorm: outXNorm, yNorm: outYNorm, start: start)
                }
                // Honest escalation: app ignored off-focus CGEvent.postToPid! (GAP-06)
                return makeOutcome(
                    ok: false,
                    layer: "ocr_vision",
                    verified: false,
                    requiresLayer4: true,
                    reason: "O aplicativo '\(win.appName)' ignorou o clique em segundo plano. Aprovação rápida (1 clique no Notch/PiP) necessária para Camada 4.",
                    xNorm: outXNorm,
                    yNorm: outYNorm,
                    start: start
                )
            }
            return makeOutcome(
                ok: false,
                layer: "ocr_vision",
                verified: false,
                requiresLayer4: true,
                reason: "Ação '\(action)' requer Camada 4 (micro-foco cooperativo aprovado pelo usuário).",
                xNorm: outXNorm,
                yNorm: outYNorm,
                start: start
            )
        }

        // ---- LAYER 4: Cooperative Micro-Focus (ONLY after explicit user 1-click approval!) ----
        let layer4Ok = try await executeLayer4Cooperative(
            targetPid: targetPid,
            windowTitle: win.title,
            action: action,
            point: targetPoint,
            text: text,
            key: key,
            modifiers: modifiers ?? [],
            scrollDeltaY: scrollDeltaY ?? -120
        )
        let verified = await verifyVisualDelta(beforeHash: beforeHash, windowId: Int(win.windowId), pid: win.pid, verify: verify)
        return makeOutcome(
            ok: layer4Ok,
            layer: "cooperative_foreground",
            verified: verified,
            requiresLayer4: false,
            reason: layer4Ok ? nil : "Não foi possível concluir a ação em Camada 4.",
            xNorm: outXNorm,
            yNorm: outYNorm,
            start: start
        )
    }

    private func verifyVisualDelta(beforeHash: UInt64?, windowId: Int?, pid: Int, verify: Bool) async -> Bool {
        guard verify, let before = beforeHash else { return true }
        try? await Task.sleep(nanoseconds: 160_000_000)
        guard let after = await WindowAndCaptureService.captureQuickHash(windowId: windowId, pid: pid) else {
            return true
        }
        return after != before
    }

    private func executeOffFocusPostToPid(
        pid: pid_t,
        action: String,
        point: CGPoint?,
        text: String?,
        key: String?,
        modifiers: [String],
        scrollDeltaY: Double
    ) throws -> Bool {
        guard let src = CGEventSource(stateID: .privateState) else { return false }

        switch action {
        case "click", "double_click", "right_click":
            guard let pt = point else { return false }
            let btn: CGMouseButton = action == "right_click" ? .right : .left
            let downType: CGEventType = action == "right_click" ? .rightMouseDown : .leftMouseDown
            let upType: CGEventType = action == "right_click" ? .rightMouseUp : .leftMouseUp
            let clicks = action == "double_click" ? 2 : 1
            for c in 1...clicks {
                guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn),
                      let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn) else {
                    return false
                }
                down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                down.postToPid(pid)
                usleep(25_000)
                up.postToPid(pid)
            }
            return true

        case "press_key":
            guard let k = key, let code = mapKeyCode(k) else { return false }
            let flags = mapModifiers(modifiers)
            return postKey(src: src, keyCode: code, flags: flags, targetPid: pid)

        case "type":
            guard let txt = text, !txt.isEmpty else { return false }
            // Send Unicode chunks safely using non-letter virtual key (kVK_Space / 0x31 replaced by unicode string)
            return postUnicodeText(src: src, text: txt, targetPid: pid)

        case "scroll":
            guard let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: Int32(scrollDeltaY), wheel2: 0, wheel3: 0) else {
                return false
            }
            ev.postToPid(pid)
            return true

        default:
            return false
        }
    }

    private func executeLayer4Cooperative(
        targetPid: pid_t,
        windowTitle: String,
        action: String,
        point: CGPoint?,
        text: String?,
        key: String?,
        modifiers: [String],
        scrollDeltaY: Double
    ) async throws -> Bool {
        let prevApp = NSWorkspace.shared.frontmostApplication
        let savedCursor = CGEvent(source: nil)?.location

        // Raise target reliably on macOS 14+ (Cooperative Activation workaround — GAP-06 / MAC-13)
        let appEl = prepareAppElement(pid: targetPid)
        _ = AXUIElementSetAttributeValue(appEl, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        let winEl = resolveWindowAxElement(appEl: appEl, titleHint: windowTitle)
        _ = AXUIElementPerformAction(winEl, kAXRaiseAction as CFString)

        if let targetApp = NSRunningApplication(processIdentifier: targetPid) {
            await MainActor.run {
                _ = targetApp.activate(options: [.activateIgnoringOtherApps])
            }
        }

        // Poll until actually frontmost (<= 500ms)
        let deadline = Date().addingTimeInterval(0.5)
        while Date() < deadline {
            if isPanicked() { return false }
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPid {
                break
            }
            try? await Task.sleep(nanoseconds: 25_000_000)
        }

        // Abort if user moved physical mouse > 20px during handoff
        if let startPos = savedCursor, let nowPos = CGEvent(source: nil)?.location {
            let dist = hypot(nowPos.x - startPos.x, nowPos.y - startPos.y)
            if dist > 20.0 {
                return false
            }
        }

        defer {
            // Restore physical mouse & previous app immediately
            if let startPos = savedCursor {
                CGWarpMouseCursorPosition(startPos)
            }
            if let prev = prevApp, prev.processIdentifier != targetPid {
                DispatchQueue.main.async {
                    _ = prev.activate(options: [])
                }
            }
        }

        guard let src = CGEventSource(stateID: .hidSystemState) else { return false }

        switch action {
        case "focus_window":
            return true

        case "click", "double_click", "right_click":
            guard let pt = point else { return false }
            let btn: CGMouseButton = action == "right_click" ? .right : .left
            let downType: CGEventType = action == "right_click" ? .rightMouseDown : .leftMouseDown
            let upType: CGEventType = action == "right_click" ? .rightMouseUp : .leftMouseUp
            let clicks = action == "double_click" ? 2 : 1
            CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
            usleep(20_000)
            for c in 1...clicks {
                guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn),
                      let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn) else {
                    return false
                }
                down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
                down.post(tap: .cghidEventTap)
                usleep(25_000)
                up.post(tap: .cghidEventTap)
            }
            usleep(40_000)
            return true

        case "type":
            guard let txt = text, !txt.isEmpty else { return false }
            // Atomic clipboard paste preserving the user's clipboard for reliable PT-BR/ABNT2/emoji input!
            return pasteTextPreservingClipboard(src: src, text: txt)

        case "press_key":
            guard let k = key, let code = mapKeyCode(k) else { return false }
            let flags = mapModifiers(modifiers)
            return postKey(src: src, keyCode: code, flags: flags, targetPid: nil)

        case "scroll":
            if let pt = point {
                CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
            }
            guard let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: Int32(scrollDeltaY), wheel2: 0, wheel3: 0) else {
                return false
            }
            ev.post(tap: .cghidEventTap)
            return true

        default:
            return false
        }
    }

    private func pasteTextPreservingClipboard(src: CGEventSource, text: String) -> Bool {
        let pb = NSPasteboard.general
        let savedString = pb.string(forType: .string)
        let savedChangeCount = pb.changeCount

        pb.clearContents()
        pb.setString(text, forType: .string)
        let injectedChangeCount = pb.changeCount

        let ok = postKey(src: src, keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand, targetPid: nil)
        usleep(90_000)

        // Restore original clipboard only if nothing else changed it
        if pb.changeCount == injectedChangeCount {
            pb.clearContents()
            if let prev = savedString {
                pb.setString(prev, forType: .string)
            }
            _ = savedChangeCount
        }
        return ok
    }

    private func postUnicodeText(src: CGEventSource, text: String, targetPid: pid_t?) -> Bool {
        let utf16 = Array(text.utf16)
        let chunkSize = 16
        var offset = 0
        while offset < utf16.count {
            let end = min(offset + chunkSize, utf16.count)
            var slice = Array(utf16[offset..<end])
            // Use neutral non-character virtual key (0xFFFF) so apps don't type 'a' (kVK_ANSI_A = 0) — GAP-06
            guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0xFFFF, keyDown: true),
                  let up = CGEvent(keyboardEventSource: src, virtualKey: 0xFFFF, keyDown: false) else {
                return false
            }
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            if let pid = targetPid {
                down.postToPid(pid)
                up.postToPid(pid)
            } else {
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
            }
            usleep(12_000)
            offset = end
        }
        return true
    }

    private func postKey(src: CGEventSource, keyCode: CGKeyCode, flags: CGEventFlags, targetPid: pid_t?) -> Bool {
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) else {
            return false
        }
        if !flags.isEmpty {
            down.flags = flags
            up.flags = flags
        }
        if let pid = targetPid {
            down.postToPid(pid)
            usleep(15_000)
            up.postToPid(pid)
        } else {
            down.post(tap: .cghidEventTap)
            usleep(15_000)
            up.post(tap: .cghidEventTap)
        }
        return true
    }

    private func mapModifiers(_ modifiers: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for m in modifiers.map({ $0.lowercased() }) {
            switch m {
            case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "alt", "option", "opt": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            default: break
            }
        }
        return flags
    }

    private func mapKeyCode(_ key: String) -> CGKeyCode? {
        switch key.lowercased() {
        case "enter", "return": return CGKeyCode(kVK_Return)
        case "tab": return CGKeyCode(kVK_Tab)
        case "space", " ": return CGKeyCode(kVK_Space)
        case "escape", "esc": return CGKeyCode(kVK_Escape)
        case "backspace", "delete": return CGKeyCode(kVK_Delete)
        case "forwarddelete": return CGKeyCode(kVK_ForwardDelete)
        case "up", "arrowup": return CGKeyCode(kVK_UpArrow)
        case "down", "arrowdown": return CGKeyCode(kVK_DownArrow)
        case "left", "arrowleft": return CGKeyCode(kVK_LeftArrow)
        case "right", "arrowright": return CGKeyCode(kVK_RightArrow)
        case "a": return CGKeyCode(kVK_ANSI_A)
        case "c": return CGKeyCode(kVK_ANSI_C)
        case "g": return CGKeyCode(kVK_ANSI_G)
        case "l": return CGKeyCode(kVK_ANSI_L)
        case "n": return CGKeyCode(kVK_ANSI_N)
        case "o": return CGKeyCode(kVK_ANSI_O)
        case "s": return CGKeyCode(kVK_ANSI_S)
        case "t": return CGKeyCode(kVK_ANSI_T)
        case "v": return CGKeyCode(kVK_ANSI_V)
        case "w": return CGKeyCode(kVK_ANSI_W)
        case "x": return CGKeyCode(kVK_ANSI_X)
        case "z": return CGKeyCode(kVK_ANSI_Z)
        default: return nil
        }
    }

    private func makeOutcome(
        ok: Bool,
        layer: String,
        verified: Bool,
        requiresLayer4: Bool,
        reason: String?,
        xNorm: Double?,
        yNorm: Double?,
        start: Date
    ) -> ActionOutcomePayload {
        ActionOutcomePayload(
            ok: ok,
            layerUsed: layer,
            verified: verified,
            requiresLayer4: requiresLayer4,
            reason: reason,
            cursorXNorm: xNorm,
            cursorYNorm: yNorm,
            durationMs: max(0, Int(Date().timeIntervalSince(start) * 1000))
        )
    }
}
