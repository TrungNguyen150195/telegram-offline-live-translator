#!/bin/bash
# Issue #55 AC-LOOK-1 experiment driver.
# Arms per case:
#   A  = baseline (production first-pass shape: [N-1] context + N, no trailing block)
#   B  = look-ahead (same + trailing N+1 do-not-translate block)
#   A2 = repeat of A (determinism/ablation control: must equal A)
cd /tmp/llm-harness
G=/tmp/qwen3-1.7b-q4.gguf
OUT=/tmp/llm-harness/lookahead_results.txt
: > "$OUT"

run() { # label, then args
  local label="$1"; shift
  echo "=== $label ===" >> "$OUT"
  ./harness_v7_lookahead "$G" "$@" 2>/dev/null >> "$OUT" 2>&1
  echo "" >> "$OUT"
}

runLA() { # label, then args (look-ahead arm)
  local label="$1"; shift
  echo "=== $label ===" >> "$OUT"
  LOOKAHEAD=1 ./harness_v7_lookahead "$G" "$@" 2>/dev/null >> "$OUT" 2>&1
  echo "" >> "$OUT"
}

B=(
"Das Studium als Linguistin hat dir auch geholfen, diese Perspektive zu gewinnen."
"Wie spät ist es in Saigon?"
"Ich wollte nur kurz Bescheid sagen, dass der Zug 10 Minuten Verspätung hat."
"Kannst du mir bitte das Salz reichen?"
"Obwohl es regnete, gingen wir spazieren und genossen die frische Luft sehr."
"1984 von George Orwell ist eines der wichtigsten Bücher des 20. Jahrhunderts!"
"Wo ist die nächste Apotheke, bitte?"
"Es tut mir leid, dass ich dich gestern so abrupt unterbrochen habe."
"Die Studiengebühren sind dieses Semester wieder gestiegen — das nervt."
"Entschuldigung, ich habe den letzten Satz nicht verstanden. Können Sie das wiederholen?"
)

# --- Podcast cases (reconstructed N-1/N+1 — no transcript file exists on this Mac; mechanism test) ---
P1N="Dann würde ich mit Sicherheit."
P1P="Und wenn du irgendwann zurück nach Vietnam ziehst?"
P1N1="Wieder vietnamesisch sprechen, jeden Tag."
P2N="Ich habe heute ein. Oder ist es."
P2P="Ich wollte dir eigentlich von gestern erzählen."
P2N1="Ein neues Rezept ausprobiert, ich bin mir noch nicht sicher."
P3N="Du bist der Sohn von Janusch und bist theoretisch 25% polnisch."
P3P="Erzähl doch mal von deiner Familie."
P3N1="Deine Großmutter kommt nämlich aus Warschau."
P4N="Dein Vater hat dir nicht mal eine."
P4P="Und hast du von ihm gehört?"
P4N1="Nachricht geschickt, als er in Berlin ankam."

for i in 1 2 3 4; do
  eval "N=\$P${i}N; P=\$P${i}P; NX=\$P${i}N1"
  run "P$i armA baseline"  "$N" "$P"
  run "P$i armA repeat (ablation control)" "$N" "$P"
  runLA "P$i armB look-ahead" "$N" "$P" "$NX"
done

# --- #49 battery as sequential triples (natural sequence, real neighbors) ---
run "B0 armA baseline (no N-1)" "${B[0]}" ""
runLA "B0 armB look-ahead (no N-1)" "${B[0]}" "" "${B[1]}"
for i in 1 2 3 4 5 6 7 8; do
  run "B$i armA baseline" "${B[$i]}" "${B[$((i-1))]}"
  run "B$i armA repeat (ablation control)" "${B[$i]}" "${B[$((i-1))]}"
  runLA "B$i armB look-ahead" "${B[$i]}" "${B[$((i-1))]}" "${B[$((i+1))]}"
done
run "B9 armA baseline (no N+1 exists)" "${B[9]}" "${B[8]}"

# --- Production first-pass form (v6, fixed 2-line context) over the full battery: zero-regression check ---
echo "=== v6 production battery (zero-regression check) ===" >> "$OUT"
./harness_v6_prod "$G" 2>/dev/null >> "$OUT" 2>&1
echo "" >> "$OUT"

echo "done -> $OUT"
