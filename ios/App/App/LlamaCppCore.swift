import Foundation

/**
 * Issue #49 — the C-level llama.cpp seam.
 *
 * `canImport(llama)` compiles in the REAL llama.cpp implementation once the
 * vendored package (llama.cpp's SwiftPM product `llama`, pinned to a b4xxx
 * release) is added to the App target (File > Add Package Dependencies, or an
 * XCLocalSwiftPackageReference + product dependency in project.pbxproj).
 * Without it, `LlamaCppCoreStub` keeps the Xcode project buildable while
 * providing the FULL plugin surface — including the real sandbox-file mmap —
 * with only the C-level generation call stubbed (deterministic echo). The
 * stub is clearly marked and reported to the JS layer via
 * isSupported() -> { core: "stub" } so device QA (AC-NLM-15..18) can never
 * mistake it for real inference.
 */
protocol LlamaCppCore {
    static var coreName: String { get }
    /// mmaps the GGUF at `path` and prepares a context of `nCtx` tokens.
    func loadModel(path: String, nCtx: Int) throws
    /// One bounded generation. `isCancelled` is polled between tokens so a
    /// superseded/abandoned call frees the compute early (AC-NLM-7).
    func generate(system: String, user: String, maxTokens: Int, temperature: Float, isCancelled: () -> Bool) throws -> String
    /// Frees the context, the mmap and the KV cache.
    func unload()
}

enum LlamaCppCoreFactory {
    static var coreName: String {
#if canImport(llama)
        return LlamaCppCoreImpl.coreName
#else
        return LlamaCppCoreStub.coreName
#endif
    }

    static func make() -> LlamaCppCore {
#if canImport(llama)
        return LlamaCppCoreImpl()
#else
        return LlamaCppCoreStub()
#endif
    }
}

// MARK: - Real llama.cpp implementation (compiled only when the package is vendored)

#if canImport(llama)
import llama

final class LlamaCppCoreImpl: LlamaCppCore {
    static let coreName = "llama.cpp"

    private var model: OpaquePointer?
    private var context: OpaquePointer?
    private var vocab: OpaquePointer?

    func loadModel(path: String, nCtx: Int) throws {
        llama_backend_init()
        var mparams = llama_model_default_params()
        // mmap-backed loader (AC-NLM-2): the OS pages the weights in lazily;
        // the file is mapped read-only, never fully read into memory.
        mparams.use_mmap = true
        mparams.use_mlock = false
        guard let m = llama_model_load_from_file(path, mparams) else {
            throw LlamaCppError.loadFailed("llama_model_load_from_file returned NULL for \(path)")
        }
        model = m
        vocab = llama_model_get_vocab(m)
        var cparams = llama_context_default_params()
        cparams.n_ctx = UInt32(nCtx)
        cparams.n_batch = UInt32(nCtx)
        guard let c = llama_init_from_model(m, cparams) else {
            unload()
            throw LlamaCppError.loadFailed("llama_init_from_model returned NULL (n_ctx=\(nCtx))")
        }
        context = c
    }

    func generate(system: String, user: String, maxTokens: Int, temperature: Float, isCancelled: () -> Bool) throws -> String {
        guard let model, let context, let vocab else {
            throw LlamaCppError.notLoaded
        }
        // Use the GGUF-embedded Qwen3 chat template; thinking disabled — we
        // need raw translations, not reasoning traces (same contract as the
        // wllama runtime).
        let messages: [llama_chat_message] = [
            llama_chat_message(role: strdup("system"), content: strdup(system)),
            llama_chat_message(role: strdup("user"), content: strdup(user)),
        ]
        defer {
            for m in messages { free(m.role); free(m.content) }
        }
        let template = llama_model_chat_template(model, nil)
        var rendered = [CChar](repeating: 0, count: 8192)
        let written = llama_chat_apply_template(
            template, messages, messages.count, true, &rendered, Int32(rendered.count)
        )
        guard written >= 0 else { throw LlamaCppError.templateFailed }
        let prompt: String = {
            var chars: [UInt8] = []
            for c in rendered where c != 0 {
                chars.append(UInt8(bitPattern: c))
            }
            return String(decoding: chars, as: UInt8.self)
        }()
        var tokens = try tokenize(prompt)
        if tokens.isEmpty { throw LlamaCppError.tokenizeFailed }

        var sparams = llama_sampler_chain_default_params()
        sparams.no_perf = false
        let sampler = llama_sampler_chain_init(sparams)
        defer { llama_sampler_free(sampler) }
        if temperature <= 0.0 {
            llama_sampler_chain_add(sampler, llama_sampler_init_greedy())
        } else {
            llama_sampler_chain_add(sampler, llama_sampler_init_temp(temperature))
            llama_sampler_chain_add(sampler, llama_sampler_init_dist(SEED_UNCHANGED))
        }

        if llama_decode(context, llama_batch_get_one(&tokens, Int32(tokens.count))) != 0 {
            throw LlamaCppError.decodeFailed
        }
        var out = ""
        for _ in 0..<maxTokens {
            if isCancelled() { throw CancellationError() }
            let token = llama_sampler_sample(sampler, context, -1)
            if llama_vocab_is_eog(vocab, token) { break }
            out += try detokenize(token)
            var next = [token]
            if llama_decode(context, llama_batch_get_one(&next, 1)) != 0 { break }
        }
        return out
    }

    func unload() {
        if let context { llama_free(context) }
        context = nil
        if let model { llama_model_free(model) }
        model = nil
        vocab = nil
        llama_backend_free()
    }

    private func tokenize(_ text: String) throws -> [llama_token] {
        guard let vocab else { throw LlamaCppError.notLoaded }
        let utf8 = Array(text.utf8)
        var tokens = [llama_token](repeating: 0, count: max(1, utf8.count + 8))
        let n = llama_tokenize(
            vocab, text, Int32(text.utf8.count), &tokens, Int32(tokens.count), true, true
        )
        if n < 0 {
            tokens = [llama_token](repeating: 0, count: Int(-n))
            let retry = llama_tokenize(
                vocab, text, Int32(text.utf8.count), &tokens, Int32(tokens.count), true, true
            )
            if retry < 0 { throw LlamaCppError.tokenizeFailed }
            tokens.removeSubrange(Int(retry)..<tokens.count)
            return tokens
        }
        tokens.removeSubrange(Int(n)..<tokens.count)
        return tokens
    }

    private func detokenize(_ token: llama_token) throws -> String {
        guard let context else { throw LlamaCppError.notLoaded }
        var buffer = [CChar](repeating: 0, count: 512)
        let n = llama_token_to_piece(context, token, &buffer, Int32(buffer.count), 0, true)
        guard n >= 0 else { throw LlamaCppError.detokenizeFailed }
        return String(cString: buffer)
    }
}

enum LlamaCppError: Error {
    case loadFailed(String)
    case notLoaded
    case templateFailed
    case tokenizeFailed
    case detokenizeFailed
    case decodeFailed
}
#endif

// MARK: - STUB (keeps the project buildable without the vendored package)

final class LlamaCppCoreStub: LlamaCppCore {
    /// STUB MARKER — surfaced through isSupported(); real inference requires
    /// the vendored llama.cpp package (see LlamaCppCore.swift header).
    static let coreName = "llama.cpp-stub"

    private var mappedPath: String?
    private var mappedRange: UnsafeMutableRawPointer?
    private var mappedSize: Int = 0

    /// The mmap contract is REAL in the stub too: the sandbox file is mapped
    /// read-only via mmap(2) — the same zero-copy discipline the real core
    /// uses — so bridge/path handling is verifiable on device before the
    /// llama.cpp package lands.
    func loadModel(path: String, nCtx: Int) throws {
        unload()
        let fd = open(path, O_RDONLY)
        guard fd >= 0 else { throw NSError(domain: "LlamaCppStub", code: 1) }
        defer { close(fd) }
        let size = Int(FileHandle(forReadingAtPath: path)?.seekToEndOfFile() ?? 0)
        guard size > 0 else { throw NSError(domain: "LlamaCppStub", code: 2) }
        guard let addr = mmap(nil, size, PROT_READ, MAP_PRIVATE, fd, 0), addr != MAP_FAILED else {
            throw NSError(domain: "LlamaCppStub", code: 3)
        }
        mappedPath = path
        mappedRange = UnsafeMutableRawPointer(addr)
        mappedSize = size
        _ = nCtx // KV-cache sizing is the real core's concern
    }

    /// STUB of ONLY the C-level llama.cpp call: deterministic echo output.
    /// NEVER ships as a translation engine — isSupported() reports "stub" and
    /// device QA (AC-NLM-15..18) must run against the vendored real core.
    func generate(system: String, user: String, maxTokens: Int, temperature: Float, isCancelled: () -> Bool) throws -> String {
        guard mappedRange != nil else { throw NSError(domain: "LlamaCppStub", code: 4) }
        _ = isCancelled()
        let sentence = user
            .components(separatedBy: .newlines)
            .last { !$0.isEmpty } ?? ""
        return "[llama.cpp-stub] \(sentence)"
    }

    func unload() {
        if let range = mappedRange, mappedSize > 0 {
            munmap(range, mappedSize)
        }
        mappedRange = nil
        mappedSize = 0
        mappedPath = nil
    }
}
