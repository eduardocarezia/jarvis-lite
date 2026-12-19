// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import Foundation

public let DESKTOP_HELPER_VERSION = "1.2.1"

/// Hard denylist enforced directly inside the native binary (defense-in-depth, GAP-02).
public let HARD_DENIED_BUNDLE_IDS: Set<String> = [
    "com.apple.terminal",
    "com.googlecode.iterm2",
    "dev.warp.warp-stable",
    "io.alacritty",
    "net.kovidgoyal.kitty",
    "com.github.wez.wezterm",
    "com.mitchellh.ghostty",
    "com.apple.keychainaccess",
    "com.apple.systempreferences",
    "com.agilebits.onepassword7",
    "com.1password.1password",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
]

public struct RpcRequestEnvelope: Decodable {
    public let id: String
    public let method: String
    public let token: String?
    public let params: [String: AnyCodable]?
}

public struct RpcResponseEnvelope: Encodable {
    public let id: String
    public let ok: Bool
    public let result: AnyCodable?
    public let error: RpcErrorPayload?
}

public struct RpcErrorPayload: Encodable {
    public let code: String
    public let message: String
}

public struct HelperError: Error {
    public let code: String
    public let message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

public struct RectPayload: Codable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double
}

public struct WindowPayload: Codable {
    public let windowId: String
    public let pid: Int
    public let appName: String
    public let appId: String
    public let title: String
    public let bounds: RectPayload
    public let scaleFactor: Double
    public let isMinimized: Bool
    public let isOnScreen: Bool
}

public struct UiNodePayload: Codable {
    public let ref: String
    public let role: String
    public let name: String
    public let value: String?
    public let enabled: Bool
    public let boundsNorm: RectPayload
    public let actions: [String]
}

public struct OcrBlockPayload: Codable {
    public let text: String
    public let confidence: Double
    public let boundsNorm: RectPayload
}

public struct CaptureResultPayload: Codable {
    public let windowId: String
    public let appName: String
    public let title: String
    public let width: Int
    public let height: Int
    public let captureBoundsPoints: RectPayload
    public let effectiveScaleX: Double
    public let effectiveScaleY: Double
    public let mimeType: String
    public let dataBase64: String
    public let ocrBlocks: [OcrBlockPayload]?
    public let capturedAt: String
}

public struct ActionOutcomePayload: Codable {
    public let ok: Bool
    public let layerUsed: String
    public let verified: Bool
    public let requiresLayer4: Bool
    public let reason: String?
    public let cursorXNorm: Double?
    public let cursorYNorm: Double?
    public let durationMs: Int
}

public func nowIso8601() -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date())
}

// Lightweight type-erased Codable for clean JSON-RPC payloads without external deps
public struct AnyCodable: Codable {
    public let value: Any

    public init(_ value: Any) {
        self.value = value
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            value = NSNull()
        } else if let b = try? container.decode(Bool.self) {
            value = b
        } else if let i = try? container.decode(Int.self) {
            value = i
        } else if let d = try? container.decode(Double.self) {
            value = d
        } else if let s = try? container.decode(String.self) {
            value = s
        } else if let arr = try? container.decode([AnyCodable].self) {
            value = arr.map { $0.value }
        } else if let dict = try? container.decode([String: AnyCodable].self) {
            value = dict.mapValues { $0.value }
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case is NSNull:
            try container.encodeNil()
        case let b as Bool:
            try container.encode(b)
        case let i as Int:
            try container.encode(i)
        case let d as Double:
            try container.encode(d)
        case let s as String:
            try container.encode(s)
        case let arr as [Any]:
            try container.encode(arr.map { AnyCodable($0) })
        case let dict as [String: Any]:
            try container.encode(dict.mapValues { AnyCodable($0) })
        case let enc as Encodable:
            try enc.encode(to: encoder)
        default:
            try container.encode(String(describing: value))
        }
    }

    public var stringValue: String? { value as? String }
    public var boolValue: Bool? { value as? Bool }
    public var intValue: Int? {
        if let i = value as? Int { return i }
        if let d = value as? Double { return Int(d) }
        if let s = value as? String { return Int(s) }
        return nil
    }
    public var doubleValue: Double? {
        if let d = value as? Double { return d }
        if let i = value as? Int { return Double(i) }
        if let s = value as? String { return Double(s) }
        return nil
    }
    public var stringArrayValue: [String]? {
        (value as? [Any])?.compactMap { $0 as? String }
    }
}

public func encodeToAnyCodable<T: Encodable>(_ payload: T) throws -> AnyCodable {
    let data = try JSONEncoder().encode(payload)
    let obj = try JSONSerialization.jsonObject(with: data, options: [])
    return AnyCodable(obj)
}
