// BergamotMtEngine (real Bergamot/Marian integration) with the worker
// boundary mocked: pack loading from the ModelStore, single-pass translate
// mapping, and error paths (AC-6/AC-14/AC-15).
import { describe, expect, it, vi } from 'vitest';
import { packFiles } from '../src/models/packArchive';
import { BergamotMtEngine, type MtWorkerLike, type MtWorkerOutMsg } from '../src/mt/real';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';
import { PivotTranslator } from '../src/mt/translator';

class FakeMtWorker implements MtWorkerLike {
  sent: Array<Record<string, unknown> & { type: string; id?: number }> = [];
  transfers: number[] = [];
  terminated = false;
  onmessage: ((ev: MessageEvent<MtWorkerOutMsg>) => void) | null = null;
  nextId = 0;

  postMessage(msg: unknown, transfer?: Transferable[]): void {
    const m = msg as Record<string, unknown> & { type: string; id?: number };
    this.sent.push(m);
    this.transfers.push(transfer?.length ?? 0);
    // emulate the worker's reply loop
    const id = m.id;
    const reply = (data: Record<string, unknown>) =>
      this.onmessage?.({ data: { ...data, id } } as MessageEvent);
    switch (m.type) {
      case 'init':
        reply({ type: 'ready' });
        break;
      case 'load':
        reply({ type: 'loaded', key: m.key });
        break;
      case 'translate':
        reply({ type: 'result', text: `[${String(m.key)}] ${String(m.text)}` });
        break;
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

function packDescriptor(id: string, bytes: Uint8Array): ModelPackDescriptor {
  return { id, kind: 'mt', langs: ['de', 'en'], url: `https://releases.test/${id}`, sha256: sha256Hex(bytes), bytes: bytes.byteLength };
}

/** Seeds packs through the real install path, with the network stubbed out. */
async function seededStore(packs: Array<[string, Uint8Array]>): Promise<ModelStore> {
  const cache = new FakePackCache();
  for (const [id, bytes] of packs) {
    const pack = packDescriptor(id, bytes);
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(pack);
  }
  return new ModelStore(cache);
}

const mtPack = (id: string) =>
  packFiles([
    { name: 'model.bin', bytes: new TextEncoder().encode(`model-of-${id}`) },
    { name: 'lex.bin', bytes: new TextEncoder().encode(`lex-of-${id}`) },
    { name: 'vocab.spm', bytes: new TextEncoder().encode(`vocab-of-${id}`) },
  ]);

function makeEngine(store: ModelStore) {
  const worker = new FakeMtWorker();
  const engine = new BergamotMtEngine({
    createWorker: () => worker,
    glueUrl: '/wasm/bergamot-translator-worker.js',
    wasmUrl: '/wasm/bergamot-translator-worker.wasm',
    loadPackBytes: (id) => store.load(id),
  });
  return { engine, worker };
}

describe('BergamotMtEngine (worker mocked)', () => {
  it('boots once with the runtime urls, then loads direct-pair packs', async () => {
    const store = await seededStore([['bergamot-de-en', mtPack('bergamot-de-en')]]);
    const { engine, worker } = makeEngine(store);

    await engine.loadPair('de->en');

    const types = worker.sent.map((m) => m.type);
    expect(types).toEqual(['init', 'load']);
    expect(worker.sent[0]).toMatchObject({ glueUrl: '/wasm/bergamot-translator-worker.js' });
    const load = worker.sent[1];
    expect(load.key).toBe('de->en');
    expect(load.transfers === undefined).toBe(true);
    // model/lex/vocab handed over as transferable buffers
    expect(worker.transfers[1]).toBe(3);

    // second loadPair is a no-op (models stay loaded)
    await engine.loadPair('de->en');
    expect(worker.sent).toHaveLength(2);
  });

  it('loads both legs of a pivot pair', async () => {
    const store = await seededStore([
      ['bergamot-de-en', mtPack('bergamot-de-en')],
      ['bergamot-en-vi', mtPack('bergamot-en-vi')],
    ]);
    const { worker, engine } = makeEngine(store);
    await engine.loadPair('de->vi');
    expect(worker.sent.filter((m) => m.type === 'load').map((m) => m.key)).toEqual(['de->en', 'en->vi']);
  });

  it('translate does exactly one direct pass and returns the worker text', async () => {
    const store = await seededStore([['bergamot-de-en', mtPack('bergamot-de-en')]]);
    const { engine, worker } = makeEngine(store);
    await engine.loadPair('de->en');
    const out = await engine.translate('Hallo Welt', 'de', 'en');
    expect(out).toBe('[de->en] Hallo Welt');
    const translates = worker.sent.filter((m) => m.type === 'translate');
    expect(translates).toHaveLength(1);
    expect(translates[0]).toMatchObject({ key: 'de->en', text: 'Hallo Welt' });
  });

  it('works behind PivotTranslator for the single direct pass', async () => {
    const store = await seededStore([['bergamot-de-en', mtPack('bergamot-de-en')]]);
    const { engine } = makeEngine(store);
    const pivot = new PivotTranslator(engine);
    await pivot.loadPair('de->en');
    expect(await pivot.translate('Hallo', 'de', 'en')).toBe('[de->en] Hallo');
  });

  it('missing pack -> actionable MODEL_NOT_INSTALLED error (AC-15)', async () => {
    const store = await seededStore([]);
    const { engine } = makeEngine(store);
    await expect(engine.loadPair('de->en')).rejects.toThrow(/not installed.*download/i);
  });

  it('corrupt pack container surfaces an actionable error', async () => {
    const bad = mtPack('bergamot-de-en');
    bad[0] = 0;
    const store = await seededStore([['bergamot-de-en', bad]]);
    const { engine } = makeEngine(store);
    await expect(engine.loadPair('de->en')).rejects.toThrow(/signature|reinstall/i);
  });

  it('pack missing a required file -> actionable error naming the file', async () => {
    const incomplete = packFiles([{ name: 'model.bin', bytes: new TextEncoder().encode('m') }]);
    const store = await seededStore([['bergamot-de-en', incomplete]]);
    const { engine } = makeEngine(store);
    await expect(engine.loadPair('de->en')).rejects.toThrow(/lex.bin/);
  });

  it('translate before loadPair fails with a clear error', async () => {
    const store = await seededStore([]);
    const { engine } = makeEngine(store);
    await expect(engine.translate('x', 'de', 'en')).rejects.toThrow(/loadPair/);
  });

  it('dispose terminates the worker and rejects pending calls', async () => {
    const store = await seededStore([['bergamot-de-en', mtPack('bergamot-de-en')]]);
    const { engine, worker } = makeEngine(store);
    await engine.loadPair('de->en');
    engine.dispose();
    expect(worker.terminated).toBe(true);
    await expect(engine.translate('x', 'de', 'en')).rejects.toThrow(/not loaded|not started|disposed/i);
  });
});

// Regression: the REAL worker (public/bergamot/bergamot-worker.js) once
// replied {type:'ready'} without echoing the request id, which hung the init
// handshake forever (captions without translations, no error). This fake
// replicates that exact real-worker behavior: ready WITHOUT id, and
// load/translate replies WITH ids.
class RealisticWorker implements MtWorkerLike {
  sent: Array<Record<string, unknown> & { type: string; id?: number }> = [];
  terminated = false;
  onmessage: ((ev: MessageEvent<MtWorkerOutMsg>) => void) | null = null;

  postMessage(msg: unknown): void {
    const m = msg as Record<string, unknown> & { type: string; id?: number };
    this.sent.push(m);
    const reply = (data: Record<string, unknown>) => this.onmessage?.({ data } as MessageEvent);
    switch (m.type) {
      case 'init':
        // THE BUG: no id echo on ready (real worker behavior before the fix).
        reply({ type: 'ready' });
        break;
      case 'load':
        reply({ type: 'loaded', id: m.id, key: m.key });
        break;
      case 'translate':
        reply({ type: 'result', id: m.id, text: `ok:${String(m.text)}` });
        break;
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('BergamotMtEngine against the real worker behavior (ready without id)', () => {
  it('init completes when ready arrives WITHOUT an id (regression)', async () => {
    const store = await seededStore([['bergamot-de-en', mtPack('bergamot-de-en')]]);
    const worker = new RealisticWorker();
    const engine = new BergamotMtEngine({
      createWorker: () => worker,
      glueUrl: '/glue.js',
      wasmUrl: '/w.wasm',
      loadPackBytes: (id) => store.load(id),
    });
    // loadPair boots the worker (init) and then loads the pack by id.
    await engine.loadPair('de->en');
    expect(worker.sent.map((m) => m.type)).toEqual(['init', 'load']);
    expect(await engine.translate('Hallo', 'de', 'en')).toBe('ok:Hallo');
  });

  it('a duplicate ready (id-less) after boot does not disturb pending calls', async () => {
    const store = await seededStore([['bergamot-de-en', mtPack('bergamot-de-en')]]);
    const worker = new RealisticWorker();
    const engine = new BergamotMtEngine({
      createWorker: () => worker,
      glueUrl: '/g.js',
      wasmUrl: '/w.wasm',
      loadPackBytes: (id) => store.load(id),
    });
    const loading = engine.loadPair('de->en');
    await vi.waitFor(() => expect(worker.sent.length).toBeGreaterThanOrEqual(1));
    worker.onmessage?.({ data: { type: 'ready' } } as MessageEvent); // stray id-less ready
    await loading;
    expect(await engine.translate('x', 'de', 'en')).toBe('ok:x');
  });
});
