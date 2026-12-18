// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import Darwin
import Foundation

public final class UnixSocketIpcServer {
    private let socketPath: String
    private let expectedToken: String?
    private let handler: (RpcRequestEnvelope) async -> RpcResponseEnvelope
    private var listenFd: Int32 = -1
    private var running = false

    public init(
        socketPath: String,
        expectedToken: String?,
        handler: @escaping (RpcRequestEnvelope) async -> RpcResponseEnvelope
    ) {
        self.socketPath = socketPath
        self.expectedToken = expectedToken
        self.handler = handler
    }

    public func start() throws {
        unlink(socketPath)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw HelperError("IPC_SOCKET_FAILED", "Failed to create AF_UNIX socket: errno=\(errno)")
        }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
        guard pathBytes.count <= maxLen else {
            close(fd)
            throw HelperError("IPC_PATH_TOO_LONG", "Unix socket path exceeds \(maxLen) bytes: \(socketPath)")
        }

        withUnsafeMutableBytes(of: &addr.sun_path) { rawBuf in
            for (idx, b) in pathBytes.enumerated() {
                rawBuf[idx] = b
            }
            rawBuf[pathBytes.count] = 0
        }

        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindRes == 0 else {
            let e = errno
            close(fd)
            throw HelperError("IPC_BIND_FAILED", "Failed to bind AF_UNIX socket at \(socketPath): errno=\(e)")
        }

        // Strict user-only permissions (0600) — GAP-01
        chmod(socketPath, 0o600)

        guard listen(fd, 16) == 0 else {
            let e = errno
            close(fd)
            unlink(socketPath)
            throw HelperError("IPC_LISTEN_FAILED", "Failed to listen on AF_UNIX socket: errno=\(e)")
        }

        self.listenFd = fd
        self.running = true

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.acceptLoop()
        }
    }

    public func stop() {
        running = false
        if listenFd >= 0 {
            close(listenFd)
            listenFd = -1
        }
        unlink(socketPath)
    }

    private func acceptLoop() {
        while running && listenFd >= 0 {
            var clientAddr = sockaddr_un()
            var clientLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    accept(listenFd, sockPtr, &clientLen)
                }
            }
            if clientFd < 0 {
                if !running { break }
                continue
            }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.handleClient(fd: clientFd)
            }
        }
    }

    private func handleClient(fd: Int32) {
        defer { close(fd) }
        var buffer = Data()
        var readChunk = [UInt8](repeating: 0, count: 8192)
        let decoder = JSONDecoder()
        let encoder = JSONEncoder()

        while running {
            let n = read(fd, &readChunk, readChunk.count)
            if n <= 0 { break }
            buffer.append(contentsOf: readChunk[0..<n])

            while let newlineIdx = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: 0..<newlineIdx)
                buffer.removeSubrange(0...newlineIdx)
                guard !lineData.isEmpty else { continue }

                let response: RpcResponseEnvelope
                do {
                    let req = try decoder.decode(RpcRequestEnvelope.self, from: lineData)
                    if let expected = expectedToken, !expected.isEmpty, req.token != expected {
                        response = RpcResponseEnvelope(
                            id: req.id,
                            ok: false,
                            result: nil,
                            error: RpcErrorPayload(code: "UNAUTHORIZED", message: "Invalid desktop IPC token.")
                        )
                    } else {
                        let sem = DispatchSemaphore(value: 0)
                        var resolved: RpcResponseEnvelope?
                        Task {
                            resolved = await self.handler(req)
                            sem.signal()
                        }
                        sem.wait()
                        response = resolved ?? RpcResponseEnvelope(
                            id: req.id,
                            ok: false,
                            result: nil,
                            error: RpcErrorPayload(code: "INTERNAL", message: "No response produced.")
                        )
                    }
                } catch {
                    response = RpcResponseEnvelope(
                        id: "parse_error",
                        ok: false,
                        result: nil,
                        error: RpcErrorPayload(code: "INVALID_JSON", message: error.localizedDescription)
                    )
                }

                if var outData = try? encoder.encode(response) {
                    outData.append(0x0A)
                    _ = outData.withUnsafeBytes { rawPtr in
                        write(fd, rawPtr.baseAddress, outData.count)
                    }
                }
            }
        }
    }
}

/// Parent-death watchdog so this helper NEVER stays orphaned if the parent app crashes or receives SIGKILL (GAP-14).
public enum ParentWatchdog {
    public static func watch(parentPid: Int32, onExit: @escaping () -> Void) {
        guard parentPid > 1 else { return }
        DispatchQueue.global(qos: .utility).async {
            let kq = kqueue()
            if kq >= 0 {
                var ev = kevent(
                    ident: UInt(parentPid),
                    filter: Int16(EVFILT_PROC),
                    flags: UInt16(EV_ADD | EV_ONESHOT),
                    fflags: UInt32(NOTE_EXIT),
                    data: 0,
                    udata: nil
                )
                var outEv = kevent()
                let res = kevent(kq, &ev, 1, &outEv, 1, nil)
                close(kq)
                if res >= 0 {
                    onExit()
                    return
                }
            }
            // Fallback poll if kqueue failed (e.g. parent already exited)
            while true {
                if kill(parentPid, 0) != 0 && errno == ESRCH {
                    onExit()
                    return
                }
                Thread.sleep(forTimeInterval: 0.5)
            }
        }
    }
}
