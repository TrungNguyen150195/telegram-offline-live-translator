/** AC-9: progress, resumable download, checksum verification. */
import { describe, expect, it } from 'vitest';
import { Downloader } from '../src/models/downloader';
import { ErrorCode } from '../src/shared/errors';
import { sha256Hex, streamOf } from './helpers';

const DATA = new TextEncoder().encode('a'.repeat(1000) + 'b'.repeat(1000));
const SHA = sha256Hex(DATA);

function fetchOk(): { fetchFn: typeof fetch; calls: { headers: Record<string, string> }[] } {
  const calls: { headers: Record<string, string> }[] = [];
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    calls.push({ headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(streamOf([DATA.slice(0, 700), DATA.slice(700)]), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('Downloader', () => {
  it('reports monotonic progress reaching 100% (AC-9)', async () => {
    const { fetchFn } = fetchOk();
    const seen: number[] = [];
    const d = new Downloader();
    const out = await d.download('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn,
      onProgress: (p) => seen.push(p.fraction),
    });
    expect(out.byteLength).toBe(DATA.byteLength);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((f, i) => i === 0 || f >= seen[i - 1])).toBe(true);
    expect(seen[seen.length - 1]).toBeCloseTo(1, 5);
  });

  it('throws a retryable CHECKSUM_MISMATCH for corrupted bytes (AC-9)', async () => {
    const { fetchFn } = fetchOk();
    const d = new Downloader();
    await expect(
      d.download('https://example.test/pack.bin', {
        expectedSha256: 'deadbeef' + SHA.slice(8),
        totalBytes: DATA.byteLength,
        fetchFn,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.ChecksumMismatch, retryable: true });
  });

  it('resumes via HTTP Range from a partial prefix (AC-9)', async () => {
    const prefix = DATA.slice(0, 400);
    const calls: { headers: Record<string, string> }[] = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      calls.push({ headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(streamOf([DATA.slice(400)]), { status: 206 });
    }) as unknown as typeof fetch;
    const d = new Downloader();
    const out = await d.download('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn,
      resumeFrom: prefix,
    });
    expect(calls[0].headers.Range).toBe('bytes=400-');
    expect(out).toEqual(DATA);
  });

  it('ignores a stale prefix when the server responds 200', async () => {
    const { fetchFn } = fetchOk();
    const d = new Downloader();
    const out = await d.download('https://example.test/pack.bin', {
      expectedSha256: SHA,
      totalBytes: DATA.byteLength,
      fetchFn,
      resumeFrom: new TextEncoder().encode('OLDOLDOLD'),
    });
    expect(out).toEqual(DATA);
  });

  it('maps fetch failure to a retryable NETWORK_OFFLINE error (AC-9/AC-15)', async () => {
    const fetchFn = (async () => {
      throw new TypeError('network down');
    }) as unknown as typeof fetch;
    const d = new Downloader();
    await expect(
      d.download('https://example.test/pack.bin', {
        expectedSha256: SHA,
        totalBytes: DATA.byteLength,
        fetchFn,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.NetworkOffline, retryable: true });
  });
});
