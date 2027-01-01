import Foundation
import llama

// Markers built from escapes so no transport layer can strip them.
let LT = "\u{3C}"   // <
let GT = "\u{3E}"   // >
let THINK_OPEN = LT + "think" + GT
let THINK_CLOSE = LT + "/think" + GT
let IM_START = LT + "|im_start|" + GT
let IM_END = LT + "|im_end|" + GT

func die(_ msg: String) -> Never { print("FATAL: \(msg)"); exit(1) }

func run() -> Int32 {
  let args = CommandLine.arguments
  guard args.count >= 3 else { die("usage: harness <gguf> <N> [N-1] [N+1]; env LOOKAHEAD=1 appends the trailing do-not-translate block") }
  var exitCode = 0

  llama_backend_init()
  var mparams = llama_model_default_params()
  mparams.load_mode = LLAMA_LOAD_MODE_MMAP
  guard let model = llama_model_load_from_file(args[1], mparams) else { die("model load failed") }
  let vocab = llama_model_get_vocab(model)
  var cparams = llama_context_default_params()
  cparams.n_ctx = 512; cparams.n_batch = 512; cparams.n_ubatch = 512
  guard let ctx = llama_init_from_model(model, cparams) else { die("ctx failed") }
  defer { llama_free(ctx); llama_model_free(model); llama_backend_free() }

  func piece(_ tok: llama_token, special: Bool) -> String {
    var pbuf = [CChar](repeating: 0, count: 256)
    let m = llama_token_to_piece(vocab, tok, &pbuf, 256, 0, special)
    return String(decoding: pbuf.prefix(max(0, Int(m))).map { UInt8(bitPattern: $0) }, as: UTF8.self)
  }
  // marker id: single-token + piece round-trip
  func tokenId(_ marker: String) -> llama_token? {
    var toks = [llama_token](repeating: 0, count: 8)
    let n = llama_tokenize(vocab, marker, Int32(marker.utf8.count), &toks, 8, false, true)
    guard n == 1 else { return nil }
    return piece(toks[0], special: true) == marker ? toks[0] : nil
  }
  let thinkOpen = tokenId(THINK_OPEN)
  let thinkClose = tokenId(THINK_CLOSE)
  print("think tokens: open=\(thinkOpen.map(String.init) ?? "none") close=\(thinkClose.map(String.init) ?? "none")")

  func tokenize(_ text: String, special: Bool) throws -> [llama_token] {
    let n = llama_tokenize(vocab, text, Int32(text.utf8.count), nil, 0, false, special)
    var cap = n > 0 ? Int(n) : Int(-n)
    if cap == 0 { cap = text.utf8.count + 8 }
    var t = [llama_token](repeating: 0, count: cap)
    let w = llama_tokenize(vocab, text, Int32(text.utf8.count), &t, Int32(cap), false, special)
    guard w >= 0 else { throw NSError(domain: "tok", code: 1) }
    t.removeSubrange(Int(w)..<t.count)
    return t
  }
  func render(system: String, user: String) throws -> String {
    let tmpl = llama_model_chat_template(model, nil)
    var messages = [
      llama_chat_message(role: strdup("system"), content: strdup(system)),
      llama_chat_message(role: strdup("user"), content: strdup(user)),
    ]
    defer { for m in messages { free(UnsafeMutableRawPointer(mutating: m.role)); free(UnsafeMutableRawPointer(mutating: m.content)) } }
    let needed = llama_chat_apply_template(tmpl, &messages, messages.count, true, nil, 0)
    guard needed > 0 else { throw NSError(domain: "tmpl", code: 1) } // template failed -> fail loudly
    var buf = [CChar](repeating: 0, count: Int(needed) + 1)
    let written = llama_chat_apply_template(tmpl, &messages, messages.count, true, &buf, Int32(needed) + 1)
    guard written > 0 else { throw NSError(domain: "tmpl", code: 2) }
    let prompt = String(decoding: buf.prefix(Int(written)).map { UInt8(bitPattern: $0) }, as: UTF8.self)
    guard prompt.contains(IM_START) && prompt.contains(IM_END) && prompt.hasSuffix(IM_START + "assistant\n") else {
      throw NSError(domain: "tmpl-unstructured", code: 3) // not a structured Qwen prompt
    }
    return prompt
  }
  func sanitize(_ raw: String) -> String {
    var t = raw
    while let open = t.range(of: THINK_OPEN) {
      if let close = t.range(of: THINK_CLOSE, range: open.upperBound..<t.endIndex) {
        t.removeSubrange(open.lowerBound..<close.upperBound)
      } else { t.removeSubrange(open.lowerBound..<t.endIndex) }
    }
    return t.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  let system = "You are a translation engine. Translate the user's German text to Vietnamese. Output ONLY the translation, nothing else. When the input contains multiple sentences, translate each one and output one translation per line, in the same order.\n\nExamples:\nGerman: Guten Morgen! Wie geht es dir heute?\nVietnamese: Chào buổi sáng! Hôm nay bạn thế nào?\nGerman: Vergiss nicht, die Tür abzuschließen, wenn du gehst.\nVietnamese: Đừng quên khóa cửa khi bạn ra ngoài."
  // Look-ahead experiment (issue #55, AC-LOOK-1): argv = <gguf> <N> [N-1] [N+1];
  // env LOOKAHEAD=1 appends N+1 as the TRAILING do-not-translate block after N.
  let nSentence = args[2]
  // empty-string args mean "absent" (e.g. battery[0] has no N-1)
  let nPrev: String? = args.count > 3 && !args[3].isEmpty ? args[3] : nil
  let nNext: String? = args.count > 4 && !args[4].isEmpty ? args[4] : nil
  let lookahead = ProcessInfo.processInfo.environment["LOOKAHEAD"] == "1"

  let sentence = nSentence

  do {
    var user = ""
    if let prev = nPrev {
      user += "Context (previous sentences, do not translate):\n" + prev + "\n\n"
    }
    if let next = nNext {
      // OQ-1a variant: NUMBERED output to force line separation
      user += "Translate each of the following 2 sentences. Reply with exactly two numbered lines, the translation of sentence 1 on line 1 and the translation of sentence 2 on line 2:\n1. " + sentence + "\n2. " + next
    } else {
      user += "Sentence to translate:\n" + sentence
    }
    let prompt = try render(system: system, user: user)
    if ProcessInfo.processInfo.environment["DEBUG_PROMPT"] == "1" {
      print("[PROMPT]\n" + prompt + "[/PROMPT]")
    }
      var tokens = try tokenize(prompt, special: true)
      // empty-think prefill: EXACTLY ONE open+close pair — only when the
      // tokenization produced the REAL special markers
      if let open = thinkOpen, let close = thinkClose {
        let prefill = try tokenize(THINK_OPEN + "\n" + THINK_CLOSE + "\n\n", special: true)
        if prefill.contains(open) && prefill.contains(close) { tokens += prefill }
      }
      llama_memory_clear(llama_get_memory(ctx), true)
      guard let batch = llama_batch_ext_init(ctx) else { die("batch") }
      var sparams = llama_sampler_chain_default_params()
      sparams.no_perf = false
      let sampler = llama_sampler_chain_init(sparams)
      // HARD suppression: think-open is unsamplable (-inf) at any temperature
      if let open = thinkOpen {
        var bias = llama_logit_bias(token: open, bias: -Float.infinity)
        llama_sampler_chain_add(sampler, llama_sampler_init_logit_bias(llama_vocab_n_tokens(vocab), 1, &bias))
      }
      let temp = Float(ProcessInfo.processInfo.environment["TEMP"] ?? "0.1") ?? 0.1
      llama_sampler_chain_add(sampler, llama_sampler_init_temp(temp))
      llama_sampler_chain_add(sampler, llama_sampler_init_dist(UInt32(ProcessInfo.processInfo.environment["SEED"] ?? "42") ?? 42))
      var out = ""
      var nPast: llama_pos = 0
      func addTokens(_ toks: [llama_token], logitsOn: Int) {
        for (i, tok) in toks.enumerated() {
          let idx = llama_batch_ext_add_token(batch, 0, tok)
          var pos = nPast
          _ = llama_batch_ext_set_pos(batch, idx, &pos)
          nPast += 1
          if i == logitsOn { _ = llama_batch_ext_set_output_logits(batch, idx, true) }
        }
      }
      addTokens(tokens, logitsOn: tokens.count - 1)
      guard llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, batch) == 0 else { die("prompt decode") }
      for _ in 0..<256 {
        let token = llama_sampler_sample(sampler, ctx, Int32(tokens.count - 1))
        if llama_vocab_is_eog(vocab, token) { break }
        if token == thinkOpen || token == thinkClose { break } // defensive stop
        var pbuf = [CChar](repeating: 0, count: 512)
        let n = llama_token_to_piece(vocab, token, &pbuf, 512, 0, false)
        out += String(decoding: pbuf.prefix(max(0, Int(n))).map { UInt8(bitPattern: $0) }, as: UTF8.self)
        llama_batch_ext_clear(batch)
        addTokens([token], logitsOn: 0)
        guard llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, batch) == 0 else { die("decode") }
        tokens = [token]
      }
      llama_batch_ext_free(batch)
      // strip think blocks WITHOUT collapsing newlines, then normalize per line
      var t = out
      while let open = t.range(of: THINK_OPEN) {
        if let close = t.range(of: THINK_CLOSE, range: open.upperBound..<t.endIndex) {
          t.removeSubrange(open.lowerBound..<close.upperBound)
        } else { t.removeSubrange(open.lowerBound..<t.endIndex) }
      }
      let dethinkt = t
      let lines = dethinkt.split(separator: "\n", omittingEmptySubsequences: false)
        .map { $0.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines) }
        .map { $0.replacingOccurrences(of: "^[12]\\.\\s+", with: "", options: .regularExpression) }
        .filter { !$0.isEmpty }
      if lines.isEmpty { exitCode = 1; print("[EMPTY] \(sentence)") }
      else { print("[ok] \(sentence) + \(nNext ?? "-")\n   -> [\(lines.count) lines] " + lines.joined(separator: " || ")) }
  } catch {
    exitCode = 1
    print("[ERROR] \(sentence) -> \(error)")
  }
  return Int32(exitCode)
}
exit(run())
