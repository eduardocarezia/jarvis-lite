// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import Vision

public enum WindowAndCaptureService {
    public static func scaleFactorForRect(_ rect: CGRect) -> Double {
        let center = CGPoint(x: rect.midX, y: rect.midY)
        for screen in NSScreen.screens {
            if screen.frame.contains(center) {
                return Double(screen.backingScaleFactor)
            }
        }
        return Double(NSScreen.main?.backingScaleFactor ?? 2.0)
    }

    private static func isWindowMinimizedAX(pid: Int, targetTitle: String) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let appEl = AXUIElementCreateApplication(pid_t(pid))
        AXUIElementSetMessagingTimeout(appEl, 0.35)
        var windowsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef) == .success,
              let axWindows = windowsRef as? [AXUIElement] else {
            return false
        }
        for win in axWindows {
            var titleRef: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &titleRef)
            let winTitle = titleRef as? String ?? ""
            if targetTitle.isEmpty || winTitle == targetTitle {
                var minRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(win, kAXMinimizedAttribute as CFString, &minRef) == .success,
                   let num = minRef as? NSNumber {
                    return num.boolValue
                }
            }
        }
        return false
    }

    public static func listWindows(
        onScreenOnly: Bool = false,
        filterPid: Int? = nil,
        filterAppName: String? = nil
    ) -> [WindowPayload] {
        let selfPid = Int(ProcessInfo.processInfo.processIdentifier)
        var opts: CGWindowListOption = [.excludeDesktopElements]
        if onScreenOnly {
            opts.insert(.optionOnScreenOnly)
        }
        let rawList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] ?? []
        var appCache: [Int: NSRunningApplication] = [:]
        var out: [WindowPayload] = []

        let appFilterLower = filterAppName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        for entry in rawList {
            guard
                let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue,
                wid > 0,
                let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
                pid > 0,
                pid != selfPid
            else { continue }

            if let fp = filterPid, fp > 0, pid != fp { continue }

            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer != 0 { continue }

            guard
                let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                let rect = CGRect(dictionaryRepresentation: boundsDict),
                rect.width >= 40,
                rect.height >= 40
            else { continue }

            let runningApp: NSRunningApplication?
            if let cached = appCache[pid] {
                runningApp = cached
            } else {
                let found = NSRunningApplication(processIdentifier: pid_t(pid))
                appCache[pid] = found
                runningApp = found
            }

            let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? runningApp?.localizedName ?? "App"
            let bundleId = runningApp?.bundleIdentifier ?? ownerName.lowercased()
            let title = (entry[kCGWindowName as String] as? String) ?? ""
            let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false

            if let afl = appFilterLower, !afl.isEmpty {
                let matchName = ownerName.lowercased().contains(afl)
                let matchBundle = bundleId.lowercased().contains(afl)
                let matchTitle = title.lowercased().contains(afl)
                if !matchName && !matchBundle && !matchTitle { continue }
            }

            let minimized = !isOnScreen && isWindowMinimizedAX(pid: pid, targetTitle: title)
            out.append(
                WindowPayload(
                    windowId: String(wid),
                    pid: pid,
                    appName: ownerName,
                    appId: bundleId,
                    title: title,
                    bounds: RectPayload(
                        x: Double(rect.origin.x),
                        y: Double(rect.origin.y),
                        width: Double(rect.size.width),
                        height: Double(rect.size.height)
                    ),
                    scaleFactor: scaleFactorForRect(rect),
                    isMinimized: minimized,
                    isOnScreen: isOnScreen
                )
            )
        }
        return out
    }

    public static func findWindow(windowId: Int?, pid: Int?) -> WindowPayload? {
        let all = listWindows(onScreenOnly: false, filterPid: pid)
        if let wid = windowId, wid > 0 {
            if let exact = all.first(where: { Int($0.windowId) == wid }) {
                return exact
            }
        }
        if let p = pid, p > 0 {
            return all.first(where: { $0.pid == p && $0.isOnScreen }) ?? all.first(where: { $0.pid == p })
        }
        return all.first(where: { $0.isOnScreen }) ?? all.first
    }

    public static func launchApp(
        appName: String?,
        bundleId: String?,
        appPath: String?,
        urlString: String?,
        arguments: [String]?,
        createNewInstance: Bool,
        hide: Bool
    ) async throws -> [String: Any] {
        // Enforce Hard Denylist before launching anything (GAP-02)
        for candidate in [bundleId, appName, appPath].compactMap({ $0?.lowercased() }) {
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            if HARD_DENIED_BUNDLE_IDS.contains(trimmed) ||
                HARD_DENIED_BUNDLE_IDS.contains(where: { trimmed.contains($0) }) ||
                trimmed == "terminal" || trimmed == "terminal.app" || trimmed == "iterm" || trimmed == "iterm2" {
                throw HelperError("APP_HARD_BLOCKED", "Aplicativo protegido bloqueado por segurança do Jarvis.")
            }
        }

        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.hides = hide
        config.createsNewApplicationInstance = createNewInstance
        if let args = arguments, !args.isEmpty {
            config.arguments = args
        }

        var resolvedUrl: URL?
        if let p = appPath, !p.isEmpty {
            let u = URL(fileURLWithPath: p)
            guard FileManager.default.fileExists(atPath: u.path) else {
                throw HelperError("NOT_FOUND", "Aplicativo não encontrado em: \(p)")
            }
            resolvedUrl = u
        } else if let bid = bundleId, !bid.isEmpty {
            resolvedUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid)
        } else if let name = appName, !name.isEmpty {
            let candidates = [
                "/Applications/\(name).app",
                "/Applications/\(name)",
                "/System/Applications/\(name).app",
                "/System/Applications/Utilities/\(name).app",
                NSHomeDirectory() + "/Applications/\(name).app",
            ]
            for c in candidates where FileManager.default.fileExists(atPath: c) {
                resolvedUrl = URL(fileURLWithPath: c)
                break
            }
        }

        let app: NSRunningApplication
        if let uStr = urlString, !uStr.isEmpty, let targetUrl = URL(string: uStr), targetUrl.scheme != nil {
            if let appUrl = resolvedUrl {
                app = try await NSWorkspace.shared.open([targetUrl], withApplicationAt: appUrl, configuration: config)
            } else {
                app = try await NSWorkspace.shared.open(targetUrl, configuration: config)
            }
        } else if let appUrl = resolvedUrl {
            app = try await NSWorkspace.shared.openApplication(at: appUrl, configuration: config)
        } else {
            throw HelperError("NOT_FOUND", "Não foi possível localizar o aplicativo solicitado.")
        }

        return [
            "ok": true,
            "pid": Int(app.processIdentifier),
            "bundleId": app.bundleIdentifier ?? bundleId ?? "",
            "appName": app.localizedName ?? appName ?? "",
            "activated": false,
            "createNewInstance": createNewInstance,
        ]
    }

    public static func captureWindow(
        windowId: Int?,
        pid: Int?,
        maxWidth: Int = 1280,
        quality: Double = 0.68,
        runOcr: Bool = false
    ) async throws -> CaptureResultPayload {
        guard CGPreflightScreenCaptureAccess() else {
            throw HelperError("PERMISSION_DENIED", "Permissão de Gravação de Tela necessária no macOS.")
        }

        let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        let targetWin: SCWindow?
        if let wid = windowId, wid > 0 {
            targetWin = shareable.windows.first(where: { Int($0.windowID) == wid })
        } else if let p = pid, p > 0 {
            targetWin = shareable.windows.first(where: { Int($0.owningApplication?.processID ?? 0) == p && $0.frame.width >= 40 })
        } else {
            targetWin = nil
        }

        guard let scWin = targetWin else {
            throw HelperError("WINDOW_NOT_FOUND", "Janela alvo não encontrada para captura.")
        }

        let bounds = scWin.frame
        guard bounds.width > 1, bounds.height > 1 else {
            throw HelperError("WINDOW_MINIMIZED", "Janela está minimizada ou sem área visível.")
        }

        let clampedMaxW = min(max(maxWidth, 320), 1920)
        let nativeScale = scaleFactorForRect(bounds)
        let rawPixelW = bounds.width * nativeScale
        let rawPixelH = bounds.height * nativeScale
        let targetW: Int
        let targetH: Int
        if rawPixelW > Double(clampedMaxW) {
            let ratio = Double(clampedMaxW) / rawPixelW
            targetW = clampedMaxW
            targetH = max(1, Int((rawPixelH * ratio).rounded()))
        } else {
            targetW = max(1, Int(rawPixelW.rounded()))
            targetH = max(1, Int(rawPixelH.rounded()))
        }

        let filter = SCContentFilter(desktopIndependentWindow: scWin)
        let config = SCStreamConfiguration()
        config.width = targetW
        config.height = targetH
        config.showsCursor = false
        config.scalesToFit = true
        if #available(macOS 14.0, *) {
            config.captureResolution = .best
        }

        let cgImage: CGImage
        if #available(macOS 14.0, *) {
            cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        } else {
            cgImage = try await captureSingleFrameMacOS13(filter: filter, configuration: config)
        }

        let imgW = cgImage.width
        let imgH = cgImage.height
        // Exact effective scale factor fixes the 33% Retina click drift bug (GAP-07 / MAC-08)!
        let effectiveScaleX = Double(imgW) / Double(bounds.width)
        let effectiveScaleY = Double(imgH) / Double(bounds.height)

        guard let jpegData = encodeJpeg(cgImage: cgImage, quality: quality) else {
            throw HelperError("ENCODE_FAILED", "Falha ao compactar captura JPEG.")
        }

        let ocrBlocks: [OcrBlockPayload]? = runOcr ? performVisionOcr(cgImage: cgImage) : nil

        return CaptureResultPayload(
            windowId: String(scWin.windowID),
            appName: scWin.owningApplication?.applicationName ?? "App",
            title: scWin.title ?? "",
            width: imgW,
            height: imgH,
            captureBoundsPoints: RectPayload(
                x: Double(bounds.origin.x),
                y: Double(bounds.origin.y),
                width: Double(bounds.size.width),
                height: Double(bounds.size.height)
            ),
            effectiveScaleX: effectiveScaleX,
            effectiveScaleY: effectiveScaleY,
            mimeType: "image/jpeg",
            dataBase64: jpegData.base64EncodedString(),
            ocrBlocks: ocrBlocks,
            capturedAt: nowIso8601()
        )
    }

    /// Fallback capture path for macOS 13 Ventura where `SCScreenshotManager` does not exist (GAP-06 / MAC-05).
    private static func captureSingleFrameMacOS13(
        filter: SCContentFilter,
        configuration: SCStreamConfiguration
    ) async throws -> CGImage {
        final class OneShotOutput: NSObject, SCStreamOutput {
            private let lock = NSLock()
            private var resumed = false
            private let continuation: CheckedContinuation<CGImage, Error>
            private let ciContext = CIContext(options: nil)

            init(_ continuation: CheckedContinuation<CGImage, Error>) {
                self.continuation = continuation
            }

            func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
                guard type == .screen, let pixelBuf = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
                lock.lock()
                if resumed {
                    lock.unlock()
                    return
                }
                resumed = true
                lock.unlock()

                let ciImage = CIImage(cvPixelBuffer: pixelBuf)
                if let cg = ciContext.createCGImage(ciImage, from: ciImage.extent) {
                    continuation.resume(returning: cg)
                } else {
                    continuation.resume(throwing: HelperError("CAPTURE_FAILED", "Falha ao converter CVPixelBuffer no macOS 13."))
                }
                Task { try? await stream.stopCapture() }
            }
        }

        let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
        return try await withCheckedThrowingContinuation { cont in
            let output = OneShotOutput(cont)
            let queue = DispatchQueue(label: "com.automatizaai.jarvis.scstream13")
            do {
                try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: queue)
                Task {
                    do {
                        try await stream.startCapture()
                    } catch {
                        cont.resume(throwing: HelperError("CAPTURE_FAILED", error.localizedDescription))
                    }
                }
            } catch {
                cont.resume(throwing: HelperError("CAPTURE_FAILED", error.localizedDescription))
            }
        }
    }

    public static func encodeJpeg(cgImage: CGImage, quality: Double) -> Data? {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let q = min(max(quality, 0.35), 0.92)
        let options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: q]
        CGImageDestinationAddImage(dest, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }

    /// Offline Apple Vision OCR with PT-BR + EN-US and single top-left Y-flip (GAP-11 / MAC-11).
    public static func performVisionOcr(cgImage: CGImage) -> [OcrBlockPayload] {
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["pt-BR", "en-US"]
        request.usesLanguageCorrection = false
        request.minimumTextHeight = 0.008
        #if arch(x86_64)
        request.recognitionLevel = .fast
        #else
        request.recognitionLevel = .accurate
        #endif

        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return []
        }

        guard let observations = request.results else { return [] }
        var blocks: [OcrBlockPayload] = []
        blocks.reserveCapacity(observations.count)
        for obs in observations {
            guard let top = obs.topCandidates(1).first else { continue }
            let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            let bb = obs.boundingBox
            // Vision uses bottom-left normalized origin; flip Y once to top-left normalized 0..1
            let topY = max(0.0, min(1.0, 1.0 - bb.origin.y - bb.size.height))
            blocks.append(
                OcrBlockPayload(
                    text: text,
                    confidence: Double(top.confidence),
                    boundsNorm: RectPayload(
                        x: max(0.0, min(1.0, Double(bb.origin.x))),
                        y: Double(topY),
                        width: max(0.0, min(1.0, Double(bb.size.width))),
                        height: max(0.0, min(1.0, Double(bb.size.height)))
                    )
                )
            )
        }
        return blocks
    }

    /// Lightweight perceptual hash of a small window capture for Layer 3 post-action verification.
    public static func captureQuickHash(windowId: Int?, pid: Int?) async -> UInt64? {
        guard let snap = try? await captureWindow(windowId: windowId, pid: pid, maxWidth: 320, quality: 0.45, runOcr: false),
              let data = Data(base64Encoded: snap.dataBase64) else {
            return nil
        }
        var hash: UInt64 = 14695981039346656037
        for byte in data {
            hash ^= UInt64(byte)
            hash = hash &* 1099511628211
        }
        return hash
    }
}
