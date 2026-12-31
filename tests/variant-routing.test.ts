// Issue #30 — single-voice routing semantics (rewritten from the issue #15
// variant-routing suite): the base tts-<lang> pack is the ONLY neural pack;
// the neural path enables when it is installed, degrades to Web Speech when
// it is not, and stale variant ids (tts-<lang>-2, pre-#30 installs) never
// enable or affect anything. The base #15 NeuralVoiceOffer flow itself is
// unchanged (covered in neural-tts.test.ts).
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

/** Pre-#30 stale variant pack id (tts-<lang>-2) — inert after issue #30. */
const staleVariant = (lang: Lang): string => `${tts(lang)}-2`;
const tts = (lang: Lang): string => `tts-${lang}`;

function makeNeuralSpeaker() {
  const loads: string[] = [];
  const speaker = new NeuralTtsSpeaker({
    createWorker: () => new FakeNeuralWorker(),
    loadVoice: async (lang) => {
      loads.push(lang);
      return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
    },
    audio: { play: async () => ({ stop() {} }) } as never,
  });
  return { speaker, loads };
}

describe('base-pack gate on the neural path (single-pack semantics, issue #30)', () => {
  it('a stale variant-only install (tts-<lang>-2) leaves canSpeak false', async () => {
    const { speaker } = makeNeuralSpeaker();
    await speaker.refreshInstalled(async () => [staleVariant('vi')]);
    expect(speaker.canSpeak('vi')).toBe(false);
  });

  it('the base install marks the language capable (existing behavior)', async () => {
    const { speaker } = makeNeuralSpeaker();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    expect(speaker.canSpeak('vi')).toBe(true);
  });

  it('installing the base later picks the language up on the next re-scan', async () => {
    const { speaker, loads } = makeNeuralSpeaker();
    // Session starts with only the stale variant installed (no base).
    await speaker.refreshInstalled(async () => [staleVariant('vi')]);
    expect(speaker.canSpeak('vi')).toBe(false);

    // The base pack installs later; the routing re-scan picks it up.
    await speaker.refreshInstalled(async () => ['tts-vi', staleVariant('vi')]);
    expect(speaker.canSpeak('vi')).toBe(true);
    // No eager load: loads are tracked only when synthesis actually runs.
    expect(loads).toEqual([]);
  });

  it('removing/evicting the base silently degrades; reinstall restores the path', async () => {
    const { speaker, loads } = makeNeuralSpeaker();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    expect(speaker.canSpeak('vi')).toBe(true);

    // Base removed (clear-models / corrupt eviction): not neural-capable.
    await speaker.refreshInstalled(async () => []);
    expect(speaker.canSpeak('vi')).toBe(false);

    // Base reinstalled: the neural path is live again (no state reset needed).
    await speaker.refreshInstalled(async () => ['tts-vi']);
    expect(speaker.canSpeak('vi')).toBe(true);
    expect(loads).toEqual([]); // no synthesis ran; nothing reloaded eagerly
  });
});

describe('adaptive routing with a stale-variant-only install', () => {
  it('the line is spoken via Web Speech — no neural attempt, no error banner', async () => {
    const { speaker: web, spoken } = fakeWebSpeaker();
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => [staleVariant('vi')]); // stale variant ONLY
    const facade = createAdaptiveSpeaker({ web, neural });

    facade.speakFinalized('s1', 'Xin chao', 'vi');

    expect(spoken).toHaveLength(1); // spoken via Web Speech
    expect(neural.canSpeak('vi')).toBe(false); // the routing gate itself
  });

  it('all speakers share the single Web Speech fallback (no pitch offsets, #30)', async () => {
    const spoken: string[] = [];
    const web = {
      enabled: true,
      setEnabled() {},
      hasVoiceFor: () => true,
      reset() {},
      cancel() {},
      speakFinalized(id: string, _t: string, _l: Lang) {
        spoken.push(id);
      },
    };
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => [staleVariant('vi')]);
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'a', 'vi');
    facade.speakFinalized('s2', 'b', 'vi');
    expect(spoken).toEqual(['s1', 's2']); // both lines spoken (fallback path alive)
  });

  it('the base pack present makes neural routing live again (regression of the gate)', async () => {
    const { speaker: web, spoken } = fakeWebSpeaker();
    const { speaker: neural } = makeNeuralSpeaker();
    await neural.refreshInstalled(async () => ['tts-vi']);
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'x', 'vi');
    await new Promise((r) => setTimeout(r, 0));
    // The neural path engaged — web stayed silent.
    expect(spoken).toEqual([]);
  });
});
