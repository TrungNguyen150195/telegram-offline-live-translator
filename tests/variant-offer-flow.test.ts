// Issue #17 — variant-pack offer decision + install outcome.
// - decideVariantOffer: the full offer gate (#15 base pack + installed
//   variant state (cross-session suppression) + one-time per-session slot).
// - installVariantPack: never-throw install with AC-15 actionable errors.
// - Post-install routing (AC-6): with the variant installed, speaker 2 uses
//   the new voice and the offer stays suppressed — no further prompts.
import { describe, expect, it } from 'vitest';
import { decideVariantOffer, installVariantPack } from '../src/app/variantOfferFlow';
import { VariantOfferPolicy } from '../src/speech/variantOffer';
import {
  NeuralTtsSpeaker,
  type NeuralWorkerLike,
  type PiperVoiceConfig,
} from '../src/speech/neural';
import type { ModelPackDescriptor } from '../src/shared/types';
import { sha256Hex } from './helpers';

describe('decideVariantOffer (issue #17, AC-2/AC-3/AC-4/AC-5)', () => {
  it('offers when the base gate passes, the variant is missing and the slot is open', () => {
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 1, alreadyOffered: false }),
    ).toBe(true);
  });

  it('AC-2: suppresses when the variant pack is ALREADY installed — even with a FRESH policy (cross-session)', () => {
    // New session: brand-new VariantOfferPolicy (in-memory, per confirmed UX),
    // but the install persists in the ModelStore -> installed state is the
    // cross-session suppression signal.
    const freshPolicy = new VariantOfferPolicy();
    expect(freshPolicy.wasOffered('en')).toBe(false);
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 2, alreadyOffered: freshPolicy.wasOffered('en') }),
    ).toBe(false);
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 3, alreadyOffered: false }),
    ).toBe(false);
  });

  it('AC-4: a declined offer keeps the slot consumed in-session; a NEW session offers again while the pack is missing', () => {
    const session = new VariantOfferPolicy();
    session.markOffered('en'); // decline consumes the slot
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 1, alreadyOffered: session.wasOffered('en') }),
    ).toBe(false); // never re-offers within the session

    // Fresh session (new policy), pack still NOT installed -> offers again.
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 1, alreadyOffered: new VariantOfferPolicy().wasOffered('en') }),
    ).toBe(true);
  });

  it('AC-5: a failed install keeps the slot consumed in-session (pack still missing); a later session may offer again', () => {
    const session = new VariantOfferPolicy();
    session.markOffered('en'); // consumed when the banner was shown
    // The install failed: the pack is still missing (1 installed voice), but
    // the slot is consumed -> no same-session re-offer.
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 1, alreadyOffered: session.wasOffered('en') }),
    ).toBe(false);
    // A later session: fresh policy -> offered again.
    expect(
      decideVariantOffer({ baseSpeakable: true, installedVoices: 1, alreadyOffered: false }),
    ).toBe(true);
  });

  it('issue #15 base gate: no offer when the neural path cannot speak the language', () => {
    expect(
      decideVariantOffer({ baseSpeakable: false, installedVoices: 1, alreadyOffered: false }),
    ).toBe(false);
  });
});

describe('installVariantPack (issue #17, AC-1/AC-5)', () => {
  function descriptor(id: string): ModelPackDescriptor {
    const bytes = new TextEncoder().encode(`bytes-of-${id}`);
    return {
      id,
      kind: 'tts',
      langs: ['en'],
      url: `https://releases.test/${id}.bin`,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    };
  }

  function makeDeps(overrides: Partial<Parameters<typeof installVariantPack>[1]> = {}) {
    const progress: Array<{ id: string; fraction: number }> = [];
    const refreshes: number[] = [];
    return {
      deps: {
        fetchFn: (async () => new Response(JSON.stringify([descriptor('tts-en-2')]), { status: 200 })) as unknown as typeof fetch,
        store: {
          install: async (pack: ModelPackDescriptor, onProgress?: (p: { fraction: number }) => void) => {
            onProgress?.({ id: pack.id, fraction: 0.5 } as never);
            return {};
          },
        },
        onProgress: (id: string, fraction: number) => progress.push({ id, fraction }),
        refresh: async () => void refreshes.push(refreshes.length + 1),
        ...overrides,
      } as Parameters<typeof installVariantPack>[1],
      progress,
      refreshes,
    };
  }

  it('AC-1: success -> ok:true, progress surfaced, post-install re-scan runs exactly once', async () => {
    const { deps, progress, refreshes } = makeDeps();
    await expect(installVariantPack('en', deps)).resolves.toEqual({ ok: true });
    expect(progress).toEqual([{ id: 'tts-en-2', fraction: 0.5 }]); // AC-7 surface unchanged
    expect(refreshes).toEqual([1]); // routing view + storage re-scanned
  });

  it('AC-5: pack missing from the manifest -> ok:false with the PACK ID in the actionable error (never throws)', async () => {
    const { deps } = makeDeps({
      fetchFn: (async () => new Response(JSON.stringify([]), { status: 200 })) as unknown as typeof fetch,
    });
    const result = await installVariantPack('en', deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/tts-en-2/);
  });

  it('AC-5: download/install failure (404, network, quota) -> ok:false with an actionable error, no throw', async () => {
    const { deps } = makeDeps({
      fetchFn: (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
    });
    const result = await installVariantPack('en', deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('You can retry later');
  });
});

describe('post-install speaker-2 routing without further prompts (issue #17, AC-6)', () => {
  const VOICE_CONFIG: PiperVoiceConfig = {
    audio: { sample_rate: 22050 },
    inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
  };

  class FakeNeuralWorker implements NeuralWorkerLike {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    postMessage(msg: unknown): void {
      const m = msg as { type: string; id: number };
      if (m.type === 'load') this.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
    }
    terminate(): void {}
  }

  it('after the install, speaker 2 is voiced with the variant and the offer gate stays closed', async () => {
    const loads: string[] = [];
    const speaker = new NeuralTtsSpeaker({
      createWorker: () => new FakeNeuralWorker(),
      loadVoice: async (lang, variant) => {
        loads.push(`${lang}:${variant}`);
        return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
      },
      audio: { play: async () => ({ stop() {} }) } as never,
    });
    // The variant install completed and the re-scan picked it up.
    await speaker.refreshInstalled(async () => ['tts-en', 'tts-en-2']);

    // No further prompt: the installed-state gate suppresses the offer even
    // for a brand-new policy (cross-session semantics).
    expect(speaker.installedVoices('en')).toBe(2);
    expect(
      decideVariantOffer({
        baseSpeakable: speaker.canSpeak('en'),
        installedVoices: speaker.installedVoices('en'),
        alreadyOffered: new VariantOfferPolicy().wasOffered('en'),
      }),
    ).toBe(false);

    // AC-6: speaker 2 uses the new voice on subsequent lines (issue #11 plan).
    speaker.speakFinalized('s2', 'hello', 'en', 2);
    await new Promise((r) => setTimeout(r, 0));
    expect(loads).toEqual(['en:1']);
  });
});
