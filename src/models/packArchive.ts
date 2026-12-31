/**
 * Pack container format ("BTPK", version 1).
 *
 * The ModelStore pipeline stores exactly one blob per pack id (atomic install,
 * SHA-256 verified on install AND on every load). Real engines need several
 * files per pack (TinyASR: model + VAD; Bergamot: model + lexicon + vocab),
 * so each pack ships as this tiny uncompressed container, unpacked right
 * after `ModelStore.load()` and before the bytes reach a WASM worker.
 *
 * Layout (all integers little-endian):
 *
 *   bytes 0..3   magic "BTPK"
 *   byte  4      format version (1)
 *   bytes 5..8   u32 headerLength
 *   header       UTF-8 JSON: {"files":[{"name":string,"size":number},...]}
 *   payload      the file bytes, concatenated in header order
 *
 * The container is deliberately uncompressed and dependency-free: the pack
 * SHA-256 therefore covers the real model bytes. The only compression is the
 * upstream artifact gzip (TinyASR .tzf.gz / .onnx.gz), which the engines
 * inflate themselves via DecompressionStream at load time.
 */

const MAGIC = 'BTPK';
export const PACK_ARCHIVE_VERSION = 1;

export interface PackEntryInput {
  name: string;
  bytes: Uint8Array;
}

/**
 * Optional per-pack metadata in the container header (issue #22, AC-22.7.1):
 * a multi-speaker voice pack can pin ONE speaker of its `speaker_id_map` so
 * a single VITS model serves multiple audible voices (one pack per speaker,
 * pack ids unchanged). Packs without the field behave exactly as before.
 */
export interface PackMetaInput {
  speakerId?: number;
}

export interface UnpackedFile {
  name: string;
  bytes: Uint8Array;
}

/** Build a pack container from named files (order preserved). */
export function packFiles(files: readonly PackEntryInput[], meta?: PackMetaInput): Uint8Array {
  if (files.length === 0) throw new Error('packFiles: no files given');
  const seen = new Set<string>();
  for (const f of files) {
    if (!f.name) throw new Error('packFiles: file name must be non-empty');
    if (seen.has(f.name)) throw new Error(`packFiles: duplicate file name '${f.name}'`);
    seen.add(f.name);
  }
  // Header key order matters for byte-stable checksums: files first, then
  // metadata — and the metadata key is OMITTED entirely when unset so packs
  // built before issue #22 keep byte-identical headers.
  const header =
    meta?.speakerId !== undefined
      ? { files: files.map((f) => ({ name: f.name, size: f.bytes.byteLength })), speakerId: meta.speakerId }
      : { files: files.map((f) => ({ name: f.name, size: f.bytes.byteLength })) };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const total = 9 + headerBytes.byteLength + files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = MAGIC.charCodeAt(i);
  out[4] = PACK_ARCHIVE_VERSION;
  view.setUint32(5, headerBytes.byteLength, true);
  out.set(headerBytes, 9);
  let offset = 9 + headerBytes.byteLength;
  for (const f of files) {
    out.set(f.bytes, offset);
    offset += f.bytes.byteLength;
  }
  return out;
}

/**
 * Unpack a container produced by `packFiles`. Throws a plain Error with an
 * actionable message on any structural damage (bad magic/version, truncated
 * header/payload) — callers map that onto AppError/tengine errors.
 */
export function unpackPack(data: Uint8Array): UnpackedFile[] {
  const { entries } = parsePackHeader(data);
  let offset = 9 + headerLength(data);
  const files: UnpackedFile[] = [];
  for (const entry of entries) {
    const name = typeof entry.name === 'string' ? entry.name : '';
    const size = typeof entry.size === 'number' ? entry.size : -1;
    if (!name || size < 0 || offset + size > data.byteLength) {
      throw new Error(`Model pack file entry '${name || '?'}' is truncated — reinstall the pack`);
    }
    files.push({ name, bytes: data.slice(offset, offset + size) });
    offset += size;
  }
  return files;
}

function headerLength(data: Uint8Array): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(5, true);
}

interface ParsedPackHeader {
  entries: { name: string; size: number }[];
  speakerId?: number;
}

/** Shared header parse (magic/version/JSON) for unpackPack + packSpeakerId. */
function parsePackHeader(data: Uint8Array): ParsedPackHeader {
  if (data.byteLength < 9) throw new Error('Model pack is truncated (container header missing)');
  if (data[0] !== 0x42 || data[1] !== 0x54 || data[2] !== 0x50 || data[3] !== 0x4b) {
    throw new Error('Model pack has an invalid container signature — reinstall the model pack');
  }
  if (data[4] !== PACK_ARCHIVE_VERSION) {
    throw new Error(`Unsupported model pack container version ${data[4]} (expected ${PACK_ARCHIVE_VERSION})`);
  }
  const headerLen = headerLength(data);
  if (9 + headerLen > data.byteLength) throw new Error('Model pack header is truncated');
  let header: { files?: { name?: unknown; size?: unknown }[]; speakerId?: unknown };
  try {
    header = JSON.parse(new TextDecoder().decode(data.subarray(9, 9 + headerLen)));
  } catch {
    throw new Error('Model pack header is not valid JSON — pack is corrupt, reinstall it');
  }
  const entries = header.files;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Model pack header lists no files');
  }
  // Issue #22 (AC-22.7.1): optional per-pack speaker pin, validated lazily
  // against the voice config by the caller (clamped there, edge case 1).
  const speakerId =
    typeof header.speakerId === 'number' && Number.isInteger(header.speakerId) && header.speakerId >= 0
      ? header.speakerId
      : undefined;
  return { entries: entries as { name: string; size: number }[], speakerId };
}

/**
 * Per-pack speaker pin (issue #22, AC-22.7.1): the speaker index a
 * multi-speaker voice pack is configured with, or undefined for packs
 * without the field (single-speaker packs — exactly the pre-#22 behavior).
 */
export function packSpeakerId(data: Uint8Array): number | undefined {
  return parsePackHeader(data).speakerId;
}

/** Find one file by exact name; undefined when the pack lacks it. */
export function findFile(files: readonly UnpackedFile[], name: string): Uint8Array | undefined {
  return files.find((f) => f.name === name)?.bytes;
}

/** Require one file by name; throws an actionable Error when absent. */
export function requireFile(files: readonly UnpackedFile[], name: string, packId: string): Uint8Array {
  const bytes = findFile(files, name);
  if (!bytes) {
    throw new Error(`Model pack '${packId}' is missing the required file '${name}' — reinstall the pack`);
  }
  return bytes;
}
