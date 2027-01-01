import Foundation
import Capacitor
import CryptoKit

/**
 * Native llama.cpp plugin (issue #49).
 *
 * Embeds llama.cpp in the app binary: the GGUF weights live as a native
 * sandbox file (Application Support/Models/<packId>.gguf) and are MMAP'd by
 * llama.cpp's mmap-backed loader — the full model never crosses the
 * Capacitor bridge and inference runs OUTSIDE the WKWebView process, so the
 * WebView JS-heap ceiling no longer caps the model size (AC-NLM-2/3/15).
 *
 * Surface (jsName "LlamaCpp"):
 *  - persistBegin/persistChunk/persistCommit: the ONE-TIME handoff of the
 *    web-verified download bytes (chunked base64, OQ-3) into the native
 *    sandbox. Atomic publication: bytes land in <packId>.gguf.tmp and are
 *    published by rename ONLY after the full-file SHA-256 matches the
 *    expected digest (AC-NLM-4/5).
 *  - nativeModelStatus: cheap sidecar-digest check for selection/readiness.
 *  - deleteModel: cache-lifecycle parity (AC-NLM-8) — no orphaned file.
 *  - loadModel/generate/abort/dispose: mmap load + off-main-thread
 *    generation on a serial background queue (AC-NLM-3/7).
 *
 * The C-level inference call is isolated in LlamaCppCore.swift (see the
 * canImport(llama) / STUB split there).
 */
@objc(LlamaCppPlugin)
public class LlamaCppPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LlamaCppPlugin"
    public let jsName = "LlamaCpp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isSupported", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "persistBegin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "persistChunk", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "persistCommit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeModelStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteModel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadModel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "generate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "abort", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dispose", returnType: CAPPluginReturnPromise),
    ]

    static let modelsDirName = "Models"
    private static let hashReadChunk = 1 << 20

    /// Serializes persist/preparation state (handles, offsets, digests).
    private let stateQueue = DispatchQueue(label: "llamacpp.state", qos: .userInitiated)
    /// Serial inference queue — NEVER the main thread (AC-NLM-3).
    private let inferenceQueue = DispatchQueue(label: "llamacpp.inference", qos: .userInitiated)
    private var core: LlamaCppCore?
    private var persistHandles: [String: FileHandle] = [:]
    private var persistOffsets: [String: Int] = [:]

    // Device-crash fix (D2, real-core QA): llama.cpp contexts are STRICTLY
    // single-threaded. Every context-touching operation (loadModel, generate,
    // unload) runs ON the serial inferenceQueue — overlapping JS generations
    // (provisional + final segments, self-test) queue up and each completes
    // statelessly (the KV cache is cleared at generation start inside the
    // core), so serialization is semantically transparent.
    /// Thread-safe cancel registry — lets abort()/supersede stop a running
    /// or queued generation WITHOUT waiting behind it (no queue hop).
    private let cancelLock = NSLock()
    private var generationCounter = 0
    private var currentGenerationId = 0
    private var cancelledGenerationIds = Set<Int>()

    deinit {
        // Never touch the context here (unknown thread; the serial queue owns
        // it). The JS dispose() path performs the awaited release; cancel a
        // possibly-running generation so its loop stops at the next token.
        cancelGeneration(0) // 0 = cancel the current generation id
    }

    // MARK: - Generation cancel registry (abort must NEVER wait behind a
    // multi-second generation — it flags and returns immediately)

    private func nextGenerationId() -> Int {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        generationCounter += 1
        currentGenerationId = generationCounter
        // NO supersede-cancel here: overlapping live generations (provisional
        // + final segments, self-test during a session) are legitimate and
        // each completes statelessly — the plugin's serial inference queue
        // orders them and the pipeline owns stale-drop semantics (AC-8).
        // Only explicit abort(id)/dispose() flag-cancel a generation.
        return currentGenerationId
    }

    /// id == 0 cancels whichever generation is current; otherwise the id.
    private func cancelGeneration(_ id: Int) {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        cancelledGenerationIds.insert(id == 0 ? currentGenerationId : id)
    }

    private func isGenerationCancelled(_ id: Int) -> Bool {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return cancelledGenerationIds.contains(id)
    }

    // MARK: - Capability

    @objc func isSupported(_ call: CAPPluginCall) {
        call.resolve(["supported": true, "core": LlamaCppCoreFactory.coreName])
    }

    // MARK: - One-time persist handoff (AC-NLM-4/5, OQ-3)

    @objc func persistBegin(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        guard !packId.isEmpty else { return call.reject("persistBegin: packId is required") }
        stateQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            do {
                let dir = try LlamaCppPlugin.modelsDirectory()
                let tmp = dir.appendingPathComponent("\(packId).gguf.tmp")
                if FileManager.default.fileExists(atPath: tmp.path) {
                    try FileManager.default.removeItem(at: tmp) // truncate a leftover temp (AC-NLM-5)
                }
                FileManager.default.createFile(atPath: tmp.path, contents: nil)
                let handle = try FileHandle(forWritingTo: tmp)
                if let old = self.persistHandles[packId] { try? old.close() }
                self.persistHandles[packId] = handle
                self.persistOffsets[packId] = 0
                call.resolve(["begun": true, "tmpPath": tmp.path])
            } catch {
                call.reject("persistBegin failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func persistChunk(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        let index = call.getInt("index") ?? -1
        guard let base64 = call.getString("base64"),
              let data = Data(base64Encoded: base64), !data.isEmpty else {
            return call.reject("persistChunk: base64 payload missing or invalid")
        }
        stateQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            guard let handle = self.persistHandles[packId] else {
                return call.reject("persistChunk: no open temp file for '\(packId)' — call persistBegin first")
            }
            guard index >= 0 else { return call.reject("persistChunk: invalid index") }
            do {
                let offset = UInt64(self.persistOffsets[packId] ?? 0)
                try handle.seek(toFileOffset: offset)
                try handle.write(contentsOf: data)
                self.persistOffsets[packId] = (self.persistOffsets[packId] ?? 0) + data.count
                call.resolve(["written": data.count])
            } catch {
                call.reject("persistChunk failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func persistCommit(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        let expected = (call.getString("sha256") ?? "").lowercased()
        guard !packId.isEmpty, !expected.isEmpty else {
            return call.reject("persistCommit: packId and sha256 are required")
        }
        stateQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            defer {
                if let handle = self.persistHandles.removeValue(forKey: packId) { try? handle.close() }
                self.persistOffsets.removeValue(forKey: packId)
            }
            do {
                let dir = try LlamaCppPlugin.modelsDirectory()
                let tmp = dir.appendingPathComponent("\(packId).gguf.tmp")
                let final = dir.appendingPathComponent("\(packId).gguf")
                // Publish by rename ONLY on a full-file checksum match — a
                // half-written file can never appear under the final path.
                let actual = try LlamaCppPlugin.sha256Hex(of: tmp) ?? ""
                guard actual == expected else {
                    try? FileManager.default.removeItem(at: tmp)
                    call.reject("persisted file checksum mismatch", "CHECKSUM_MISMATCH")
                    return
                }
                if FileManager.default.fileExists(atPath: final.path) {
                    try FileManager.default.removeItem(at: final) // stale digest replaced on re-download
                }
                try FileManager.default.moveItem(at: tmp, to: final)
                try LlamaCppPlugin.digestFile(at: dir.appendingPathComponent("\(packId).gguf.sha256"), write: actual)
                call.resolve([
                    "persisted": true,
                    "path": final.path,
                    "bytes": (try FileManager.default.attributesOfItem(atPath: final.path)[.size] as? Int) ?? 0,
                    "sha256": actual,
                ])
            } catch {
                call.reject("persistCommit failed: \(error.localizedDescription)")
            }
        }
    }

    // MARK: - Status / lifecycle (AC-NLM-5/8)

    @objc func nativeModelStatus(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        let expected = call.getString("sha256")?.lowercased()
        stateQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            do {
                let dir = try LlamaCppPlugin.modelsDirectory()
                let final = dir.appendingPathComponent("\(packId).gguf")
                guard FileManager.default.fileExists(atPath: final.path) else {
                    return call.resolve(["persisted": false])
                }
                let digest = try LlamaCppPlugin.digestFile(at: dir.appendingPathComponent("\(packId).gguf.sha256")) // read sidecar
                var result: [String: Any] = [
                    "persisted": true,
                    "path": final.path,
                    "bytes": (try? FileManager.default.attributesOfItem(atPath: final.path)[.size] as? Int) ?? 0,
                ]
                if let digest {
                    result["sha256Matches"] = expected.map { digest == $0 } ?? true
                }
                call.resolve(result)
            } catch {
                call.reject("nativeModelStatus failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func deleteModel(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        stateQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            do {
                let dir = try LlamaCppPlugin.modelsDirectory()
                for name in ["\(packId).gguf", "\(packId).gguf.sha256", "\(packId).gguf.tmp"] {
                    let url = dir.appendingPathComponent(name)
                    if FileManager.default.fileExists(atPath: url.path) {
                        try FileManager.default.removeItem(at: url)
                    }
                }
                call.resolve(["deleted": true])
            } catch {
                call.reject("deleteModel failed: \(error.localizedDescription)")
            }
        }
    }

    // MARK: - Mmap load + generation (AC-NLM-2/3/5/7)

    @objc func loadModel(_ call: CAPPluginCall) {
        let packId = call.getString("packId") ?? ""
        let expected = (call.getString("sha256") ?? "").lowercased()
        let nCtx = call.getInt("nCtx") ?? 512
        guard !packId.isEmpty, !expected.isEmpty else {
            return call.reject("loadModel: packId and sha256 are required")
        }
        stateQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            do {
                let dir = try LlamaCppPlugin.modelsDirectory()
                let final = dir.appendingPathComponent("\(packId).gguf")
                guard FileManager.default.fileExists(atPath: final.path) else {
                    return call.reject("native model '\(packId)' is not persisted", "MODEL_NOT_PERSISTED")
                }
                // Full-file verification BEFORE the mmap — a corrupt native
                // file is never loaded as a translation engine (AC-NLM-5).
                let actual = try LlamaCppPlugin.sha256Hex(of: final) ?? ""
                guard actual == expected else {
                    call.reject("native model '\(packId)' is corrupt on disk", "CHECKSUM_MISMATCH")
                    return
                }
                // Serial preparation; inference below stays off the main thread.
                self.inferenceQueue.async { [weak self] in
                    guard let self else { return call.reject("plugin deallocated") }
                    do {
                        let core = LlamaCppCoreFactory.make()
                        try core.loadModel(path: final.path, nCtx: nCtx)
                        self.core?.unload()
                        self.core = core
                        call.resolve([
                            "loaded": true,
                            "path": final.path,
                            "bytes": (try? FileManager.default.attributesOfItem(atPath: final.path)[.size] as? Int) ?? 0,
                        ])
                    } catch {
                        call.reject("loadModel failed: \(error.localizedDescription)")
                    }
                }
            } catch {
                call.reject("loadModel failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func generate(_ call: CAPPluginCall) {
        let system = call.getString("system") ?? ""
        let user = call.getString("user") ?? ""
        let maxTokens = call.getInt("maxTokens") ?? 128
        let temperature = Float(call.getDouble("temperature") ?? 0.1)
        // Issue the id OUTSIDE the queue (cheap, lock-protected); the actual
        // decode runs synchronously ON the serial inferenceQueue below, so
        // overlapping generations are queued, never concurrent (D2 fix).
        let generationId = nextGenerationId()
        inferenceQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            // `core` is ONLY ever accessed on inferenceQueue (loadModel /
            // generate / dispose) — no cross-queue reads.
            guard let core = self.core else {
                return call.reject("no native model loaded — call loadModel first", "MODEL_NOT_LOADED")
            }
            // Already cancelled while queued (abort / supersede / dispose).
            if self.isGenerationCancelled(generationId) {
                return call.reject("generation cancelled", "GENERATION_CANCELLED")
            }
            do {
                let text = try core.generate(
                    system: system,
                    user: user,
                    maxTokens: maxTokens,
                    temperature: temperature,
                    isCancelled: { [weak self] in self?.isGenerationCancelled(generationId) ?? true }
                )
                if self.isGenerationCancelled(generationId) {
                    // The result of a cancelled/abandoned generation never
                    // reaches the caption (AC-NLM-7).
                    call.reject("generation cancelled", "GENERATION_CANCELLED")
                    return
                }
                call.resolve(["text": text])
            } catch is CancellationError {
                call.reject("generation cancelled", "GENERATION_CANCELLED")
            } catch {
                call.reject("generate failed: \(error.localizedDescription)")
            }
        }
    }

    @objc func abort(_ call: CAPPluginCall) {
        // Flag-only (lock-protected, no queue hop): works while a generation
        // is running OR queued; the loop polls the flag between tokens and
        // frees the compute early (AC-NLM-7). Never waits behind a decode.
        cancelGeneration(0)
        call.resolve(["aborted": true])
    }

    @objc func dispose(_ call: CAPPluginCall) {
        // Cancel the current generation first (flag — immediate), then hop to
        // the serial queue: the unload runs AFTER any in-flight generation
        // block finishes, so the context is never freed under a decode.
        cancelGeneration(0)
        inferenceQueue.async { [weak self] in
            guard let self else { return call.reject("plugin deallocated") }
            self.cancelLock.lock()
            self.cancelledGenerationIds.removeAll()
            self.cancelLock.unlock()
            self.core?.unload()
            self.core = nil
            call.resolve(["released": true])
        }
    }

    // MARK: - Sandbox helpers

    static func modelsDirectory() throws -> URL {
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: false
        )
        let dir = base.appendingPathComponent(modelsDirName, isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    /// Streaming full-file SHA-256 (1 MiB reads; ~460 MB hashes in ~1 s).
    static func sha256Hex(of url: URL) throws -> String? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while autoreleasepool(invoking: { () -> Bool in
            let data = handle.readData(ofLength: hashReadChunk)
            if data.isEmpty { return false }
            hasher.update(data: data)
            return true
        }) {}
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// Sidecar digest read/write: cheap integrity checks without re-hashing.
    static func digestFile(at url: URL, write digest: String? = nil) throws -> String? {
        if let digest {
            try digest.data(using: .utf8)?.write(to: url, options: .atomic)
            return digest
        }
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return String(data: try Data(contentsOf: url), encoding: .utf8)
    }
}
