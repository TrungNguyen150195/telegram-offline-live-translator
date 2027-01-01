#!/usr/bin/env python3
"""Issue #55 OQ-1 round 2: guarded pair-and-split measurement.
Runs harness_v8_pair (pair mode) + harness_v7_lookahead (first-pass baseline)
over the #51 corpus de clips (sliding consecutive pairs), the de-frag chains,
and the 4 reconstructed podcast triples. Applies the accept-guard and records
everything to JSONL + a summary."""
import json, re, subprocess, sys, os

HARNESS = "/tmp/llm-harness"
MODEL = "/tmp/qwen3-1.7b-q4.gguf"
CORPUS = "/Users/macbook/Documents/project/telegram-offline-live-translator/scripts/asr-bench/corpus.json"
OUT = os.environ.get("OUT", "/tmp/llm-harness/guard_results.jsonl")

CJK = re.compile(r"[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]")
# meta-commentary / English leakage at line start (Vietnamese translations never start with these)
META = re.compile(r"^(here|note|okay|sure|let me|i (will|'ll|am)|translation|as an|sorry|unsere|note:)\b", re.I)

def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    return r.stdout

def parse_lines(out):
    """Parse harness_v8 output: '[N lines] l1 || l2' after '   -> '."""
    for line in out.splitlines():
        if line.startswith("   -> ["):
            m = re.match(r"\s*-> \[(\d+) lines\] (.*)$", line)
            if m:
                return int(m.group(1)), [x.strip() for x in m.group(2).split(" || ")]
        if line.startswith("[EMPTY]") or line.startswith("[ERROR]"):
            return 0, []
    return None, []

def parse_single(out):
    for line in out.splitlines():
        if line.startswith("   -> "):
            return line[6:].strip()
        if line.startswith("[EMPTY]") or line.startswith("[ERROR]"):
            return ""
    return ""

def guard(lines, src):
    """Accept-guard: exactly 2 non-empty lines, no CJK, no meta-commentary,
    no untranslated echo of the source. Returns (ok, reason)."""
    nonempty = [l for l in lines if l]
    if len(nonempty) != 2:
        return False, f"line-count={len(nonempty)}"
    for i, l in enumerate(nonempty):
        if CJK.search(l):
            return False, f"cjk-glyph line{i+1}"
        if META.search(l):
            return False, f"meta-commentary line{i+1}"
        if l.strip(".!?") == src.strip(".!?"):
            return False, f"untranslated-echo line{i+1}"
        if len(l) < 2:
            return False, f"degenerate line{i+1}"
    # NOTE (honest limit): the guard CANNOT verify that line 1 corresponds to N
    # and line 2 to N+1 (order swap / content swap is semantically undetectable
    # without understanding). It also cannot detect a merged-but-split-wrong
    # sentence boundary inside a line. Documented in the handoff.
    return True, "ok"

def build_pairs():
    d = json.load(open(CORPUS))
    clips = d["clips"]
    pairs = []
    def by_set(s):
        return [c for c in clips if c["set"] == s]
    # (a) sliding consecutive pairs per de set, committed order
    for setname in ("de-fleurs", "de-podcast"):
        cs = by_set(setname)
        for i in range(len(cs) - 1):
            ctx = cs[i-1]["reference"] if i > 0 else ""
            pairs.append({
                "id": f"{setname}-{i:02d}+{i+1:02d}", "set": setname,
                "N": cs[i]["reference"], "N1": cs[i+1]["reference"],
                "ctx": ctx, "refN": cs[i]["reference"],
            })
    # (b) de-frag chains: consecutive frag pairs + full chain merged with a successor
    fs = by_set("de-frag")
    for i in range(len(fs) - 1):
        pairs.append({"id": f"de-frag-{i+1:02d}+{i+2:02d}", "set": "de-frag",
                      "N": fs[i]["reference"], "N1": fs[i+1]["reference"],
                      "ctx": "", "refN": fs[i]["reference"]})
    chain = " ".join(f["reference"] for f in fs)
    pairs.append({"id": "de-frag-chain+successor", "set": "de-frag",
                  "N": chain, "N1": by_set("de-fleurs")[0]["reference"],
                  "ctx": "", "refN": chain})
    # (c) reconstructed podcast triples (round-1 P1..P4)
    tri = [
        ("P1", "Und wenn du irgendwann zurück nach Vietnam ziehst?",
         "Dann würde ich mit Sicherheit.", "Wieder vietnamesisch sprechen, jeden Tag."),
        ("P2", "Ich wollte dir eigentlich von gestern erzählen.",
         "Ich habe heute ein. Oder ist es.", "Ein neues Rezept ausprobiert, ich bin mir noch nicht sicher."),
        ("P3", "Erzähl doch mal von deiner Familie.",
         "Du bist der Sohn von Janusch und bist theoretisch 25% polnisch.",
         "Deine Großmutter kommt nämlich aus Warschau."),
        ("P4", "Und hast du von ihm gehört?",
         "Dein Vater hat dir nicht mal eine.", "Nachricht geschickt, als er in Berlin ankam."),
    ]
    for name, ctx, n, n1 in tri:
        pairs.append({"id": f"podcast-{name}", "set": "podcast-triple",
                      "N": n, "N1": n1, "ctx": ctx, "refN": n})
    return pairs

def main():
    lo, hi = int(sys.argv[1]), int(sys.argv[2])
    pairs = build_pairs()
    mode = "w" if lo == 0 else "a"
    with open(OUT, mode) as f:
        for p in pairs[lo:hi]:
            import os
            binname = os.environ.get("PAIR_BIN", "harness_v8_pair")
            pair_out = run([f"{HARNESS}/{binname}", MODEL, p["N"], p["ctx"], p["N1"]])
            n_lines, lines = parse_lines(pair_out)
            ok, reason = guard(lines, p["N"])
            base_out = run([f"{HARNESS}/harness_v7_lookahead", MODEL, p["N"], p["ctx"]])
            baseline = parse_single(base_out)
            rec = dict(p); rec.update({
                "pairLines": n_lines, "pairLinesRaw": lines,
                "guardAccepted": ok, "guardReason": reason,
                "baseline": baseline,
            })
            f.write(json.dumps(rec, ensure_ascii=False) + "\n"); f.flush()
            tag = "OK " if ok else "REJ"
            print(f"[{tag}] {p['id']} lines={n_lines} reason={reason}", flush=True)

if __name__ == "__main__":
    main()
