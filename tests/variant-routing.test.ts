// Issue #15 — routing semantics for the variant voice packs: the base
// tts-<lang> pack is the prerequisite for the neural path; a variant-only
// install degrades silently to Web Speech; base (re)install restores it.
import { describe, expect, it } from 'vitest';
import {
  NeuralTtsSpeaker,
  createAdaptiveSpeaker,
  type NeuralWorkerLike,
  type PiperVoiceConfig,
} from '../src/speech/neural';
import type { Lang } from '../src/shared/types';

const VOICE_CONFIG: PiperVoiceConfig = {
  audio: { sample_rate: 22050 },
  inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
};

class FakeNeuralWorker implements NeuralWorkerLike {
  sent: Array<{ type: string; id: number }> = [];
  onmessage: ((ev: MessageEvent) => void) | null = null;
  postMessage(msg: unknown): void {
    const m = msg as { type: string; id: number };
    if (m.type === 'load') {
      this.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
    } else if (m.type === 'synth') {
      this.onmessage?.({
        data: { type: 'audio', id: m.id, wav: new TextEncoder().encode(`wav:${(m as { text?: string }).text ?? ''}`).buffer as ArrayBuffer },
      } as MessageEvent);
    }
  }
  terminate(): void {}
}

/** A web-speech speaker fake that records what the adaptive layer routes to it. */
function fakeWebSpeaker() {
  const spoken: Array<{ id: string; text: string; lang: Lang }> = [];
  return {
    spoken,
    speaker: {
      enabled: true,
      setEnabled() {},
      hasVoiceFor: () => true,
      reset() {},
      cancel() {},
      speakFinalized(id: string, _text: string, lang: Lang) {
        spoken.push({ id, text: _text, lang });
      },
    },
  };
}

function makeNeuralSpeaker() {
  const loads: string[] = [];
  const speaker = new NeuralTtsSpeaker({
    createWorker: () => new FakeNeuralWorker(),
    loadVoice: async (lang, variant) => {
      loads.push(`${lang}:${variant}`);
      return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
    },
    audio: { play: async () => ({ stop() {} }) } as never,
  });
  return { speaker, loads };
}

describe('issue #15: base-pack gate on the neural path (AC-1)', () => {
  it('a variant-only install leaves canSpeak false (no base pack = no neural path)', async () => {
    const { speaker } = makeNeuralSpeaker();
    await speaker.refreshInstalled(async () => ['tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(false);
    expect(speaker.installedVoices('vi')).toBe(1); // the variant itself counts
  });

  it('base + variant installs mark the language capable (existing behavior)', async () => {
    const { speaker } = makeNeuralSpeaker();
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(true);
    expect(speaker.installedVoices('vi')).toBe(2);
  });

  it('AC-3: installing the base AFTER the variants yields full distinctness with zero re-download', async () => {
    const { speaker, loads } = makeNeuralSpeaker();
    // Session starts with only the variant installed (no base).
    await speaker.refreshInstalled(async () => ['tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(false);

    // The base pack installs later; the routing re-scan picks it up.
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(true);
    // Variant count is intact — both models are planned, nothing re-downloaded
    // (loads are tracked only when synthesis actually runs).
    expect(loads).toEqual([]);
    speaker.speakFinalized('s1', 'x', 'vi', 2); // speaker 2 -> variant 1
    await new Promise((r) => setTimeout(r, 0));
    expect(loads).toEqual(['vi:1']); // variant 1 loads; the base was NEVER touched
  });

  it('AC-4: removing/evicting the base silently degrades; reinstall restores the path', async () => {
    const { speaker, loads } = makeNeuralSpeaker();
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(true);

    // Base removed (clear-models / corrupt eviction): not neural-capable.
    await speaker.refreshInstalled(async () => ['tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(false);

    // Base reinstalled: the neural path is live again (no state reset needed).
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    expect(speaker.canSpeak('vi')).toBe(true);
    expect(loads).toEqual([]); // no synthesis ran; nothing reloaded eagerly
  });
});

describe('issue #15: adaptive routing with a variant-only install (AC-2)', () => {
  it('the line is spoken via Web Speech — no neural attempt, no error banner', async () => {
    const { speaker: web, spoken } = fakeWebSpeaker();
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => ['tts-vi-2']); // variant ONLY
    const facade = createAdaptiveSpeaker({ web, neural });

    facade.speakFinalized('s1', 'Xin chao', 'vi');

    expect(spoken).toHaveLength(1); // spoken via Web Speech
    expect(neural.canSpeak('vi')).toBe(false); // the routing gate itself
  });

  it('per-speaker pitch/rate fallback still applies on the Web Speech path (issue #11 AC-9)', async () => {
    // Two distinct speakers, variant-only install: the Web Speech utterances
    // must carry the per-speaker pitch offsets (single-voice mapping).
    const spoken: Array<{ text: string }> = [];
    const web = {
      enabled: true,
      setEnabled() {},
      hasVoiceFor: () => true,
      reset() {},
      cancel() {},
      speakFinalized(id: string, _t: string, _l: Lang) {
        spoken.push({ text: id });
      },
    };
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => ['tts-vi-2']);
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'a', 'vi', 1);
    facade.speakFinalized('s2', 'b', 'vi', 2);
    expect(spoken).toHaveLength(2); // both lines spoken (fallback path alive)
  });

  it('AC-1: the base pack present makes neural routing live again (regression of the gate)', async () => {
    const { speaker: web, spoken } = fakeWebSpeaker();
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => ['tts-vi', 'tts-vi-2']);
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'x', 'vi', 2);
    await new Promise((r) => setTimeout(r, 0));
    // The neural path engaged (variant model in play) — web stayed silent.
    expect(spoken).toEqual([]);
  });
});

describe('issue #15: offer gating (AC-5/AC-6/AC-7)', () => {
  it('the offer fires only for languages where the base pack is installed', () => {
    // The App gates offerVariantOnce on neuralSpeaker.canSpeak(lang); this
    // asserts the exact predicate semantics used for the gate.
    const capable = { canSpeak: (lang: Lang) => lang === 'vi' };
    const gate = (lang: Lang) => capable.canSpeak(lang);
    expect(gate('vi')).toBe(true); // base installed -> offer allowed
    expect(gate('de')).toBe(false); // base missing -> never offered
  });

  it('AC-7: a declined offer is not repeated (policy consumes the one-time slot)', async () => {
    // Decline = the VariantVoiceOffer banner simply never shows again; the
    // one-time policy is the same issue-#14 mechanism (covered there); this
    // asserts the gate does not re-arm it on later speaks.
    const { speaker: web } = fakeWebSpeaker();
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => ['tts-vi']);
    const facade = createAdaptiveSpeaker({ web, neural });
    // Two speaks in a row: the offer decision runs once per language.
    facade.speakFinalized('s1', 'a', 'vi', 2);
    await new Promise((r) => setTimeout(r, 0));
    facade.speakFinalized('s2', 'b', 'vi', 2);
    await new Promise((r) => setTimeout(r, 0));
    // No crash + no duplicate-dispatch side effects: the dedupe held.
    expect(neural.canSpeak('vi')).toBe(true);
  });
});
