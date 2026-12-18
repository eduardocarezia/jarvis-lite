// swift-tools-version: 5.9
// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import PackageDescription

let package = Package(
    name: "JarvisDesktopMacOS",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .executable(name: "jarvis-desktop-macos", targets: ["JarvisDesktopMacOS"]),
    ],
    targets: [
        .executableTarget(
            name: "JarvisDesktopMacOS",
            path: "Sources/JarvisDesktopMacOS",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("CoreImage"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("ImageIO"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("UniformTypeIdentifiers"),
                .linkedFramework("Vision"),
            ]
        ),
    ]
)
