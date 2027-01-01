import Foundation

/**
 * Issue #49 — the C-level llama.cpp seam.
 *
 * `canImport(llama)` compiles in the REAL llama.cpp implementation. The
 * dependency is the SwiftPM package `llama.swift` (mattt/llama.swift, pinned
 * 3.3.0 — bundles the OFFICIAL llama.cpp v1.3.0 prebuilt xcframework,
 * b13865, which fully supports Qwen3 architectures). Its `LlamaSwift`
 * product does `@_exported import llama`, so the C API module `llama` is
 * visible to this file once the package is linked into the App target.
 *
 * Without the package, `LlamaCppCoreStub` keeps headless/CI builds working
 * (the full plugin surface with a real mmap(2) of the sandbox file and a
 * deterministic echo generation). The stub is clearly marked and reported
 * to the JS layer via isSupported() -> { core: "llama.cpp-stub" } so device
 * QA can never mistake it for real inference.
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

// MARK: - Real llama.cpp implementation (compiled when the package is linked)

#if canImport(llama)
import llama

/// CONCURRENCY CONTRACT (device-crash fix, real-core QA): a llama.cpp
/// context is STRICTLY single-threaded. The owning plugin serializes every
/// call into LlamaCppCoreImpl on ONE serial DispatchQueue (loadModel /
/// generate / unload) — this type itself performs NO locking and MUST NOT be
/// called concurrently. Overlapping JS generations are therefore queued by
/// the caller; each runs statelessly (the KV cache is cleared at generation
/// start), so serialization is semantically transparent.
final class LlamaCppCoreImpl: LlamaCppCore {
    static let coreName = "llama.cpp"

    private var model: OpaquePointer?
    private var context: OpaquePointer?
    private var vocab: OpaquePointer?
    /// llama_backend_init/free bookkeeping (guarded by the caller's serial
    /// queue): free is only ever paired with a completed init.
    private var backendInitialized = false

    // MARK: Load (mmap-backed — the GGUF is NEVER read fully into memory)

    func loadModel(path: String, nCtx: Int) throws {
        unload()
        llama_backend_init()
        backendInitialized = true
        var mparams = llama_model_default_params()
        // AC-NLM-2: mmap-backed loader — the OS pages the weights in lazily;
        // the file is mapped read-only, no full-file read into memory.
        mparams.load_mode = LLAMA_LOAD_MODE_MMAP
        guard let m = llama_model_load_from_file(path, mparams) else {
            llama_backend_free()
            throw LlamaCppError.loadFailed("llama_model_load_from_file returned NULL for \(path)")
        }
        model = m
        vocab = llama_model_get_vocab(m)
        var cparams = llama_context_default_params()
        cparams.n_ctx = UInt32(nCtx)
        cparams.n_batch = UInt32(nCtx)
        cparams.n_ubatch = UInt32(nCtx)
        guard let c = llama_init_from_model(m, cparams) else {
            llama_model_free(m)
            model = nil
            vocab = nil
            llama_backend_free()
            throw LlamaCppError.loadFailed("llama_init_from_model returned NULL (n_ctx=\(nCtx))")
        }
        context = c
    }

    // MARK: Generation (decode loop, Qwen3 chat template, bounded sampling)

    func generate(system: String, user: String, maxTokens: Int, temperature: Float, isCancelled: () -> Bool) throws -> String {
        guard let model, let context, let vocab else {
            throw LlamaCppError.notLoaded
        }
        // Same chat-template semantics the wllama runtime gets from its jinja
        // flag: render system+user through the GGUF-embedded template. The JS
        // prompt layer (src/mt/llm/prompt.ts) builds the two strings; the
        // model must return ONLY the completion.
        let prompt = try Self.renderChatPrompt(model: model, system: system, user: user)
        var tokens = try Self.tokenize(vocab, prompt)
        if tokens.isEmpty { throw LlamaCppError.tokenizeFailed }
        // Qwen3 thinking hard-switch (mirrors wllama's enable_thinking=false):
        // when the template uses <think> markers, seed the assistant turn with
        // an EMPTY think block so the model emits raw translations. The JS
        // sanitizer strips any residual reasoning blocks regardless.
        if prompt.contains("<think>") {
            tokens += try Self.tokenize(vocab, "<think>\n\n</think>\n\n", addSpecial: false)
        }
        // Stateless per call (MtEngine contract): the prompt carries the full
        // context, so start from a CLEAN KV cache and position 0 every time.
        llama_memory_clear(llama_get_memory(context), true)

        guard let batch = llama_batch_ext_init(context) else { throw LlamaCppError.batchFailed }
        defer { llama_batch_ext_free(batch) }

        // Sampler chain: near-greedy for translation (temperature from the
        // request, default 0.1 from the JS layer); greedy at t <= 0.
        var sparams = llama_sampler_chain_default_params()
        sparams.no_perf = false
        let sampler = llama_sampler_chain_init(sparams)
        defer { llama_sampler_free(sampler) }
        if temperature <= 0.0 {
            llama_sampler_chain_add(sampler, llama_sampler_init_greedy())
        } else {
            llama_sampler_chain_add(sampler, llama_sampler_init_temp(temperature))
            llama_sampler_chain_add(sampler, llama_sampler_init_dist(LLAMA_DEFAULT_SEED))
        }

        var out = ""
        var nPast: llama_pos = 0

        // (1) Prompt batch: all prompt tokens, logits only on the last.
        try Self.addTokens(batch, tokens, from: &nPast, withLogitsOn: tokens.count - 1)
        guard llama_process(context, LLAMA_PROCESS_TYPE_DECODE, batch) == 0 else {
            throw LlamaCppError.decodeFailed
        }

        // (2) Decode loop: sample -> detokenize -> feed back, stop at EOG.
        for _ in 0..<maxTokens {
            if isCancelled() { throw CancellationError() }
            let token = llama_sampler_sample(sampler, context, Int32(tokens.count - 1))
            if llama_vocab_is_eog(vocab, token) { break }
            out += try Self.piece(vocab, token)
            llama_batch_ext_clear(batch)
            var next = [token]
            try Self.addTokens(batch, next, from: &nPast, withLogitsOn: 0)
            guard llama_process(context, LLAMA_PROCESS_TYPE_DECODE, batch) == 0 else {
                throw LlamaCppError.decodeFailed
            }
            tokens = next
        }
        return out
    }

    // MARK: Teardown

    func unload() {
        if let context { llama_free(context) }
        context = nil
        if let model { llama_model_free(model) }
        model = nil
        vocab = nil
        // Pair the backend free with a completed init only (idempotency guard
        // — never frees a backend that was never initialized).
        if backendInitialized {
            llama_backend_free()
            backendInitialized = false
        }
    }

    // MARK: Helpers (thinnest possible wrappers over the C API)

    /// Render system+user through the model's GGUF-embedded chat template
    /// (the jinja equivalent of wllama's `jinja: true`).
    private static func renderChatPrompt(model: OpaquePointer, system: String, user: String) throws -> String {
        let tmpl = llama_model_chat_template(model, nil)
        var messages = [
            llama_chat_message(role: strdup("system"), content: strdup(system)),
            llama_chat_message(role: strdup("user"), content: strdup(user)),
        ]
        defer {
            for m in messages {
                free(UnsafeMutableRawPointer(mutating: m.role))
                free(UnsafeMutableRawPointer(mutating: m.content))
            }
        }
        // Two-pass: the first call reports the required buffer size.
        let needed = llama_chat_apply_template(tmpl, &messages, messages.count, true, nil, 0)
        let size = needed > 0 ? Int(needed) + 1 : 8192
        var buf = [CChar](repeating: 0, count: size)
        let written = llama_chat_apply_template(tmpl, &messages, messages.count, true, &buf, Int32(size))
        guard written >= 0 else { throw LlamaCppError.templateFailed }
        return String(decoding: buf.prefix(Int(written)).map { UInt8(bitPattern: $0) }, as: UTF8.self)
    }

    /// Tokenize (parse_special=true: the rendered template contains the
    /// special markers; add_special=false: the template already added them).
    private static func tokenize(_ vocab: OpaquePointer, _ text: String, addSpecial: Bool = false) throws -> [llama_token] {
        let n = llama_tokenize(vocab, text, Int32(text.utf8.count), nil, 0, addSpecial, true)
        var capacity = n > 0 ? Int(n) : Int(-n)
        if capacity == 0 { capacity = Int(text.utf8.count) + 8 }
        var tokens = [llama_token](repeating: 0, count: capacity)
        let written = llama_tokenize(vocab, text, Int32(text.utf8.count), &tokens, Int32(capacity), addSpecial, true)
        guard written >= 0 else { throw LlamaCppError.tokenizeFailed }
        tokens.removeSubrange(Int(written)..<tokens.count)
        return tokens
    }

    /// Add tokens at successive positions; logits output on one entry.
    private static func addTokens(
        _ batch: OpaquePointer, _ tokens: [llama_token], from nPast: inout llama_pos, withLogitsOn logitsIdx: Int
    ) throws {
        for (i, tok) in tokens.enumerated() {
            let idx = llama_batch_ext_add_token(batch, 0, tok)
            guard idx >= 0 else { throw LlamaCppError.batchFailed }
            var pos = nPast
            guard llama_batch_ext_set_pos(batch, idx, &pos) else { throw LlamaCppError.batchFailed }
            nPast += 1
            if i == logitsIdx {
                guard llama_batch_ext_set_output_logits(batch, idx, true) else { throw LlamaCppError.batchFailed }
            }
        }
    }

    /// Detokenize one piece (special=false — raw output text only).
    private static func piece(_ vocab: OpaquePointer, _ token: llama_token) throws -> String {
        var buf = [CChar](repeating: 0, count: 512)
        var n = llama_token_to_piece(vocab, token, &buf, Int32(buf.count), 0, false)
        if n > Int32(buf.count) { // retry with the exact size
            buf = [CChar](repeating: 0, count: Int(n) + 1)
            n = llama_token_to_piece(vocab, token, &buf, Int32(buf.count), 0, false)
        }
        guard n >= 0 else { throw LlamaCppError.detokenizeFailed }
        return String(decoding: buf.prefix(Int(n)).map { UInt8(bitPattern: $0) }, as: UTF8.self)
    }
}

enum LlamaCppError: Error {
    case loadFailed(String)
    case notLoaded
    case templateFailed
    case tokenizeFailed
    case batchFailed
    case detokenizeFailed
    case decodeFailed
}
#endif

// MARK: - STUB (headless/CI builds without the linked package)

final class LlamaCppCoreStub: LlamaCppCore {
    /// STUB MARKER — surfaced through isSupported(); real inference requires
    /// the linked llama.swift package (see LlamaCppCore.swift header).
    static let coreName = "llama.cpp-stub"

    private var mappedRange: UnsafeMutableRawPointer?
    private var mappedSize: Int = 0

    /// The mmap contract is REAL in the stub too: the sandbox file is mapped
    /// read-only via mmap(2) — the same zero-copy discipline the real core
    /// uses — so bridge/path handling is verifiable before the package lands.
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
        mappedRange = UnsafeMutableRawPointer(addr)
        mappedSize = size
        _ = nCtx // KV-cache sizing is the real core's concern
    }

    /// STUB of ONLY the C-level llama.cpp call: deterministic echo output.
    func generate(system: String, user: String, maxTokens: Int, temperature: Float, isCancelled: () -> Bool) throws -> String {
        guard mappedRange != nil else { throw NSError(domain: "LlamaCppStub", code: 4) }
        _ = isCancelled()
        _ = system; _ = maxTokens; _ = temperature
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
    }
}
