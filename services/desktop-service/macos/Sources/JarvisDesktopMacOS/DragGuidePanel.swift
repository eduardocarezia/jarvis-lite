// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

@MainActor
private final class NonActivatingDragPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor
private final class FirstClickButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

@MainActor
private final class AppDragSourceView: NSView, NSDraggingSource {
    private let appBundlePath: String
    private let iconImageView = NSImageView()
    private let captionLabel = NSTextField(labelWithString: "Arraste ↑")
    private var mouseDownEvent: NSEvent?
    private var mouseDownLocation: NSPoint = .zero
    private var dragStarted = false
    private var trackingArea: NSTrackingArea?
    private var isHovered = false {
        didSet { needsDisplay = true }
    }

    init(appBundlePath: String, frame: NSRect) {
        self.appBundlePath = appBundlePath
        super.init(frame: frame)
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true

        let icon = NSWorkspace.shared.icon(forFile: appBundlePath)
        icon.size = NSSize(width: 60, height: 60)
        iconImageView.image = icon
        iconImageView.imageScaling = .scaleProportionallyUpOrDown
        iconImageView.frame = NSRect(x: (frame.width - 60) / 2, y: 32, width: 60, height: 60)
        iconImageView.unregisterDraggedTypes()
        addSubview(iconImageView)

        captionLabel.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold)
        captionLabel.textColor = NSColor(srgbRed: 0.29, green: 0.87, blue: 0.50, alpha: 1.0)
        captionLabel.alignment = .center
        captionLabel.frame = NSRect(x: 4, y: 10, width: frame.width - 8, height: 16)
        addSubview(captionLabel)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .cursorUpdate],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        trackingArea = area
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .openHand)
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        NSCursor.openHand.set()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        NSCursor.arrow.set()
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let bgRect = bounds.insetBy(dx: 1, dy: 1)
        let path = NSBezierPath(roundedRect: bgRect, xRadius: 14, yRadius: 14)

        let bgColor = isHovered
            ? NSColor(srgbRed: 0.09, green: 0.14, blue: 0.18, alpha: 1.0)
            : NSColor(srgbRed: 0.06, green: 0.10, blue: 0.13, alpha: 1.0)
        bgColor.setFill()
        path.fill()

        let strokeColor = NSColor(srgbRed: 0.29, green: 0.87, blue: 0.50, alpha: isHovered ? 0.95 : 0.70)
        strokeColor.setStroke()
        path.lineWidth = 1.8
        let pattern: [CGFloat] = [5, 4]
        path.setLineDash(pattern, count: pattern.count, phase: 0)
        path.stroke()
    }

    override func mouseDown(with event: NSEvent) {
        mouseDownEvent = event
        mouseDownLocation = convert(event.locationInWindow, from: nil)
        dragStarted = false
        NSCursor.closedHand.push()
    }

    override func mouseUp(with event: NSEvent) {
        mouseDownEvent = nil
        dragStarted = false
        NSCursor.pop()
    }

    override func mouseDragged(with event: NSEvent) {
        guard !dragStarted else { return }
        let current = convert(event.locationInWindow, from: nil)
        let dist = hypot(current.x - mouseDownLocation.x, current.y - mouseDownLocation.y)
        guard dist >= 3.0 else { return }

        dragStarted = true
        let fileUrl = NSURL(fileURLWithPath: appBundlePath)
        let draggingItem = NSDraggingItem(pasteboardWriter: fileUrl)
        let dragIcon = NSWorkspace.shared.icon(forFile: appBundlePath)
        dragIcon.size = NSSize(width: 64, height: 64)
        let dragFrame = NSRect(x: current.x - 32, y: current.y - 32, width: 64, height: 64)
        draggingItem.setDraggingFrame(dragFrame, contents: dragIcon)
        beginDraggingSession(with: [draggingItem], event: mouseDownEvent ?? event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        .copy
    }

    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        dragStarted = false
        mouseDownEvent = nil
        NSCursor.pop()
    }
}

@MainActor
public final class DragGuidePanelController {
    public static let shared = DragGuidePanelController()

    private var panel: NonActivatingDragPanel?
    private var pollTimer: Timer?
    private var statusContainer: NSView?
    private var statusBadge: NSTextField?
    private var currentPane: String = "accessibility"

    private init() {}

    public func show(pane: String) {
        close()
        currentPane = pane.lowercased() == "screen_recording" ? "screen_recording" : "accessibility"

        let width: CGFloat = 452
        let height: CGFloat = 148
        let screen = NSScreen.main ?? NSScreen.screens.first
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1352, height: 848)
        let x = round(visible.midX - width / 2)
        let y = round(visible.minY + 34)

        let p = NonActivatingDragPanel(
            contentRect: NSRect(x: x, y: y, width: width, height: height),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.isFloatingPanel = true
        p.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.statusWindow)) + 1)
        p.hidesOnDeactivate = false
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isMovableByWindowBackground = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        let root = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        root.wantsLayer = true
        root.layer?.backgroundColor = NSColor(srgbRed: 0.027, green: 0.043, blue: 0.055, alpha: 0.97).cgColor
        root.layer?.cornerRadius = 16
        root.layer?.borderWidth = 1.2
        root.layer?.borderColor = NSColor(srgbRed: 0.29, green: 0.87, blue: 0.50, alpha: 0.58).cgColor
        p.contentView = root

        let bundlePath = PermissionsService.detectAppBundlePath()
        let dragTile = AppDragSourceView(appBundlePath: bundlePath, frame: NSRect(x: 16, y: 18, width: 96, height: 112))
        root.addSubview(dragTile)

        let isScreen = currentPane == "screen_recording"
        let eyebrow = NSTextField(labelWithString: isScreen ? "PERMISSÃO · GRAVAÇÃO DE TELA" : "PERMISSÃO · ACESSIBILIDADE")
        eyebrow.font = NSFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
        eyebrow.textColor = NSColor(srgbRed: 0.37, green: 0.92, blue: 0.83, alpha: 1.0)
        eyebrow.frame = NSRect(x: 128, y: 114, width: 270, height: 16)
        root.addSubview(eyebrow)

        let closeBtn = FirstClickButton(title: "✕", target: self, action: #selector(handleClose))
        closeBtn.isBordered = false
        closeBtn.wantsLayer = true
        closeBtn.layer?.cornerRadius = 6
        closeBtn.layer?.borderWidth = 1
        closeBtn.layer?.borderColor = NSColor(white: 1.0, alpha: 0.16).cgColor
        closeBtn.contentTintColor = NSColor(srgbRed: 0.58, green: 0.64, blue: 0.72, alpha: 1.0)
        closeBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        closeBtn.frame = NSRect(x: width - 38, y: 112, width: 24, height: 22)
        root.addSubview(closeBtn)

        let heading = NSTextField(labelWithString: isScreen ? "Arraste o Jarvis para Gravação de Tela" : "Arraste o Jarvis para a lista acima")
        heading.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        heading.textColor = NSColor(srgbRed: 0.94, green: 0.96, blue: 0.98, alpha: 1.0)
        heading.frame = NSRect(x: 128, y: 88, width: 306, height: 20)
        root.addSubview(heading)

        let descText = isScreen
            ? "Segure o ícone ao lado e solte direto na lista de Gravação de Tela (habilita Mini-TV PiP e OCR)."
            : "Segure o ícone ao lado e solte direto na lista de Acessibilidade (1 arraste, sem precisar clicar antes)."
        let desc = NSTextField(wrappingLabelWithString: descText)
        desc.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        desc.textColor = NSColor(srgbRed: 0.58, green: 0.64, blue: 0.72, alpha: 1.0)
        desc.frame = NSRect(x: 128, y: 50, width: 306, height: 34)
        root.addSubview(desc)

        let statusWrap = NSView(frame: NSRect(x: 128, y: 18, width: 236, height: 24))
        statusWrap.wantsLayer = true
        statusWrap.layer?.cornerRadius = 8
        statusWrap.layer?.backgroundColor = NSColor(srgbRed: 0.055, green: 0.078, blue: 0.098, alpha: 1.0).cgColor
        statusWrap.layer?.borderWidth = 1
        statusWrap.layer?.borderColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        root.addSubview(statusWrap)
        statusContainer = statusWrap

        let status = NSTextField(labelWithString: "Aguardando liberação...")
        status.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .medium)
        status.textColor = NSColor(srgbRed: 0.98, green: 0.75, blue: 0.14, alpha: 1.0)
        status.alignment = .left
        status.frame = NSRect(x: 10, y: 4, width: 216, height: 15)
        statusWrap.addSubview(status)
        statusBadge = status

        let openBtn = FirstClickButton(title: "Ajustes", target: self, action: #selector(handleReopenSettings))
        openBtn.isBordered = false
        openBtn.wantsLayer = true
        openBtn.layer?.cornerRadius = 8
        openBtn.layer?.backgroundColor = NSColor(srgbRed: 0.07, green: 0.10, blue: 0.13, alpha: 1.0).cgColor
        openBtn.layer?.borderWidth = 1
        openBtn.layer?.borderColor = NSColor(white: 1.0, alpha: 0.16).cgColor
        openBtn.contentTintColor = NSColor(srgbRed: 0.94, green: 0.96, blue: 0.98, alpha: 1.0)
        openBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        openBtn.frame = NSRect(x: 372, y: 18, width: 64, height: 24)
        root.addSubview(openBtn)

        p.orderFrontRegardless()
        panel = p

        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.checkGranted()
            }
        }
    }

    public func close() {
        pollTimer?.invalidate()
        pollTimer = nil
        panel?.orderOut(nil)
        panel = nil
        statusContainer = nil
        statusBadge = nil
    }

    private func checkGranted() {
        let granted = currentPane == "screen_recording"
            ? CGPreflightScreenCaptureAccess()
            : AXIsProcessTrusted()
        guard granted else { return }

        pollTimer?.invalidate()
        pollTimer = nil
        statusBadge?.stringValue = "Liberado com sucesso ✓"
        statusBadge?.textColor = NSColor(srgbRed: 0.29, green: 0.87, blue: 0.50, alpha: 1.0)
        statusContainer?.layer?.backgroundColor = NSColor(srgbRed: 0.29, green: 0.87, blue: 0.50, alpha: 0.15).cgColor
        statusContainer?.layer?.borderColor = NSColor(srgbRed: 0.29, green: 0.87, blue: 0.50, alpha: 0.55).cgColor

        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
            self?.close()
        }
    }

    @objc private func handleClose() {
        close()
    }

    @objc private func handleReopenSettings() {
        _ = PermissionsService.openSystemSettings(pane: currentPane)
    }
}
