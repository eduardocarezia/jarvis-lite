// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

public struct PermissionsPayload: Codable {
    public let platform: String
    public let serviceOnline: Bool
    public let accessibility: String
    public let screenRecording: String
    public let isTranslocated: Bool
    public let appBundlePath: String
    public let ocrEngine: String
    public let captureBackend: String
    public let checkedAt: String
}

public enum PermissionsService {
    public static func detectAppBundlePath() -> String {
        let exe = ProcessInfo.processInfo.arguments.first ?? Bundle.main.bundlePath
        var url = URL(fileURLWithPath: exe).resolvingSymlinksInPath()
        for _ in 0..<8 {
            if url.pathExtension.lowercased() == "app" {
                return url.path
            }
            let parent = url.deletingLastPathComponent()
            if parent.path == url.path { break }
            url = parent
        }
        return Bundle.main.bundlePath
    }

    public static func isTranslocated(bundlePath: String) -> Bool {
        if bundlePath.contains("/AppTranslocation/") || bundlePath.hasPrefix("/Volumes/") {
            return true
        }
        return false
    }

    public static func check(promptAccessibility: Bool = false, promptScreenRecording: Bool = false) -> PermissionsPayload {
        let axGranted: Bool
        if promptAccessibility {
            let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            let opts = [key: true] as CFDictionary
            axGranted = AXIsProcessTrustedWithOptions(opts)
        } else {
            axGranted = AXIsProcessTrusted()
        }

        var screenGranted = CGPreflightScreenCaptureAccess()
        if !screenGranted && promptScreenRecording {
            screenGranted = CGRequestScreenCaptureAccess()
        }

        let bundlePath = detectAppBundlePath()
        let captureBackend: String
        if #available(macOS 14.0, *) {
            captureBackend = "ScreenCaptureKit (macOS 14+ SCScreenshotManager)"
        } else {
            captureBackend = "ScreenCaptureKit (macOS 13 SCStream)"
        }

        return PermissionsPayload(
            platform: "darwin",
            serviceOnline: true,
            accessibility: axGranted ? "granted" : "denied",
            screenRecording: screenGranted ? "granted" : "denied",
            isTranslocated: isTranslocated(bundlePath: bundlePath),
            appBundlePath: bundlePath,
            ocrEngine: "Apple Vision (pt-BR/en-US)",
            captureBackend: captureBackend,
            checkedAt: nowIso8601()
        )
    }

    public static func openSystemSettings(pane: String) -> Bool {
        let uri: String
        switch pane.lowercased() {
        case "accessibility":
            uri = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case "screen_recording", "screen":
            uri = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        default:
            uri = "x-apple.systempreferences:com.apple.preference.security?Privacy"
        }
        guard let url = URL(string: uri) else { return false }
        return NSWorkspace.shared.open(url)
    }

    public static func resetTcc(kind: String, bundleId: String = "com.automatizaai.jarvislite") -> Bool {
        let service: String
        switch kind.lowercased() {
        case "accessibility":
            service = "Accessibility"
        case "screen_recording", "screen":
            service = "ScreenCapture"
        default:
            return false
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
        proc.arguments = ["reset", service, bundleId]
        do {
            try proc.run()
            proc.waitUntilExit()
            return proc.terminationStatus == 0
        } catch {
            return false
        }
    }
}
