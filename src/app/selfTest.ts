/**
 * On-device self-test harness (issue #40 device verification).
 *
 * Opt-in via `?selftest=1`: runs the REAL translation path end-to-end without
 * microphone/UI interaction — model gate (download+cache), engine selection,
 * bergamot worker boot, model load, one translation — logging every step as
 * `[selftest]` lines so the console (simulator --console-pty / device syslog)
 * shows exactly where the pipeline fails on a given device.
 *
 * Never runs unless explicitly requested; a thrown error is caught and logged.
 */
import { ModelStore } from '../models/store';
import { CacheStoragePackCache } from '../models/cacheStorageAdapter';
import { ensureModelsForPair } from './modelGate';
import { selectEngineMode, httpRuntimeProbe } from '../engines/selection';
import { createEngineContext } from '../engines/context';
import { parsePair } from '../shared/languages';
import { translateWithTimings } from '../mt/translator';
import type { LangPair } from '../shared/types';


/** Renders each step in a fixed on-screen overlay (device has no console). */
function overlay(): void {
  if (document.getElementById('selftest-overlay')) return;
  const box = document.createElement('div');
  box.id = 'selftest-overlay';
  box.setAttribute(
    'style',
    'position:fixed;inset:auto 8px 8px 8px;z-index:99999;background:rgba(0,0,0,.85);color:#0f0;' +
      'font:11px/1.5 monospace;padding:8px;border-radius:8px;max-height:45%;overflow:auto;white-space:pre-wrap',
  );
  document.body.appendChild(box);
}

const collected: string[] = [];

function show(msg: string): void {
  overlay();
  const box = document.getElementById('selftest-overlay');
  if (box) box.textContent += msg + '\n';
  log(msg);
  collected.push(msg);
}

/** POST all collected lines to the QA report receiver (LAN Mac). */
async function report(): Promise<void> {
  try {
    await fetch('http://192.168.178.74:8788/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at: Date.now(), href: location.href, lines: collected }),
    });
    show('report sent to Mac ✓');
  } catch (err) {
    show('report POST failed: ' + String(err));
  }
}

/** Attempt an actual Web Speech utterance and record end/error/timeout. */
async function speakTest(lang: string): Promise<void> {
  const synth = globalThis.speechSynthesis;
  if (!synth) return;
  const voice = (synth.getVoices() ?? []).find((v) => v.lang?.toLowerCase().startsWith(lang));
  show(`speakTest: uttering "Xin chào" voice=${voice ? voice.name + ' [' + voice.lang + ']' : 'DEFAULT'}`);
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (what: string) => {
      if (settled) return;
      settled = true;
      show('speakTest result: ' + what);
      resolve();
    };
    try {
      const u = new SpeechSynthesisUtterance('Xin chào');
      if (voice) u.voice = voice;
      u.lang = voice?.lang ?? 'vi-VN';
      u.onend = () => finish('utterance ENDED (speech produced)');
      u.onerror = (e) => finish('utterance ERROR: ' + String((e as { error?: string }).error ?? e));
      synth.speak(u);
      setTimeout(() => finish('TIMEOUT 5s — no end/error event (speechSynthesis inert in this WebView?)'), 5000);
    } catch (err) {
      finish('threw: ' + String(err));
    }
  });
}

const log = (step: string, extra = ''): void => {
  show(`${step}${extra ? ' — ' + extra : ''}`);
};


/** Dump speechSynthesis availability + full voice list (device TTS debugging). */
function dumpVoices(): void {
  const synth = typeof globalThis !== 'undefined' ? globalThis.speechSynthesis : undefined;
  if (!synth) {
    show('speechSynthesis: NOT AVAILABLE in this WebView ❌');
    return;
  }
  const voices = synth.getVoices() ?? [];
  show(`speechSynthesis: available, ${voices.length} voices`);
  const vi = voices.filter((v) => /^vi/i.test(v.lang ?? ''));
  const de = voices.filter((v) => /^de/i.test(v.lang ?? ''));
  const fmt = (v: { name?: string; lang?: string; localService?: boolean }) =>
    `  - ${v.name} [${v.lang}] local=${String(v.localService)}`;
  if (vi.length === 0) show('  vi voices: NONE — install: Cai dat > Tro nen > Noi dung duoc noi > Giong noi > Tieng Viet');
  else vi.forEach((v) => show(fmt(v)));
  if (de.length === 0) show('  de voices: NONE (German system voice not installed)');
  else de.slice(0, 4).forEach((v) => show(fmt(v)));
  show(`  (total voices listed: ${voices.length})`);
}

/**
 * Voice probe for device QA — MUST be called from a user gesture (iOS gates
 * speechSynthesis on gestures, and a boot-time getVoices() call was observed
 * to hang the WKWebView WebContent process, which iOS then kills and reloads:
 * the 'start' reload loop in the issue #40 QA session).
 */
export async function runVoiceProbe(): Promise<void> {
  try {
    dumpVoices();
    await speakTest('vi');
    await report();
  } catch (err) {
    show('probe FAILED: ' + String(err));
  }
}

export async function runSelfTest(pair: LangPair): Promise<void> {
  log('start', `pair=${pair}`);
  try {
    const store = new ModelStore(new CacheStoragePackCache());
    log('model-gate: downloading missing packs…');
    const gate = await ensureModelsForPair({ store }, pair);
    log('model-gate done', `ok=${gate.ok} offline=${gate.offline} error=${gate.error ?? 'none'}`);
    if (!gate.ok) return;

    const selection = await selectEngineMode(store, pair, { probeRuntime: httpRuntimeProbe() });
    log('engine-selection', `mode=${selection.mode} missing=${selection.missingPacks.join(',') || 'none'}`);
    if (selection.mode !== 'real') return;

    const ctx = createEngineContext({ mode: 'real', store, onEngineError: (m) => log('engine-error', m) });
    log('mt: booting bergamot worker + loading models…');
    const t0 = performance.now();
    const mt = await ctx.getMt(pair);
    log('mt ready', `${Math.round(performance.now() - t0)}ms`);

    const { from, to } = parsePair(pair);
    const t1 = performance.now();
    const result = await translateWithTimings(mt, 'Guten Morgen, wie geht es dir?', from, to);
    log('translate done', `${Math.round(performance.now() - t1)}ms -> "${result.text}"`);

    ctx.dispose();
    log('DONE ✅');
  } catch (err) {
    log('FAILED ❌', err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    if (err instanceof Error && err.stack) console.info(`[selftest] stack: ${err.stack}`);
  }
}
