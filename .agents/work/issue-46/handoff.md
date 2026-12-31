# GitHub Issue #46 — 484 MB LLM pack download jetsams WKWebView at ~100% (download loops forever)
- **Type:** Bug
- **Issue:** #46 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/46)
- **Branch:** `fix/issue-46-llm-pack-download` (off `main` @ afcd1b7)
- **Current Stage:** READY_FOR_DEVICE_QA
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY
- **Summary / Expected vs. Actual:**
  - **Expected (AC-LLM-9/11, device QA on iPhone 14 Pro Max, iOS 26, build from PR #45 head 465d659):** the `llm-qwen3-0.6b-q4` pack (~484 MB, HuggingFace) downloads once with per-pack progress, lands verified in Cache Storage, and the session starts offline from cache.
  - **Actual:** progress reaches ~95–100%, then the app resets (WKWebView jetsam / page reload) and the user is asked to download again — forever. Nothing is persisted.
  - **Repro:** start a de<->vi session (flag on) → consent to the ~484 MB LLM pack download → observe the loop above.
- **Root Cause (memory profile, `src/models/downloader.ts` + `installer.ts` + `checksum.ts`):** the pipeline was designed for ≤115 MB packs; 484 MB blows the WKWebView heap (~1–1.5 GB jetsam ceiling):
  1. `Downloader.download` accumulated the whole body in `chunks: Uint8Array[]` (~484 MB);
  2. `concat(chunks)` allocated a second full copy (~968 MB peak);
  3. `crypto.subtle.digest` on the full buffer added another WebKit-side copy (~1.45 GB peak — jetsam right at the end);
  4. `AtomicInstaller.doInstall`: `cache.put(partial)` → `cache.get(partial)` → full re-hash → `cache.put(final)` — repeated full-size copies;
  5. `ModelStore.load` re-verified with a full-buffer digest on every load.
- **Acceptance Criteria:**
  - [ ] **AC-DL-L1:** Downloading a 484 MB pack on-device completes without WKWebView reload/jetsam; the pack lands in Cache Storage verified and a session start uses it offline.
  - [ ] **AC-DL-L2:** Peak JS heap during download+install stays bounded (single preallocated `totalBytes` buffer, no `concat`, no full-buffer `crypto.subtle.digest` — incremental SHA-256 over stream chunks).
  - [ ] **AC-DL-L3:** Atomic-install semantics are preserved (a failed/interrupted install never publishes a corrupt pack; checksum verified before publish; resume still works).
  - [ ] **AC-DL-L4:** `store.load()` re-verification for large packs does not double the peak memory (incremental hash over the loaded buffer).
  - [ ] **AC-DL-L5:** All existing tests stay green; new unit tests cover the streaming path (chunked fake stream, checksum verification during stream, abort/cleanup, resume) without requiring 484 MB in CI.
- **Edge Cases & Non-Regression Scope:** AC-9 progress/resume/checksum, AC-10 storage indicator, AC-14 cache-first/offline, AC-15 error taxonomy (quota, checksum, offline), single-flight installs (issue #9), corrupt-eviction on load, retryable aborts. No pipeline changes; ships behind the same `VITE_LLM_MT` flag path.
- **Open Questions:** None.

## Dev Implementation
- **Root Cause / Design Approach:**
  - **Pure-JS incremental SHA-256** (`src/models/sha256.ts`, new): standard FIPS 180-4 compression with a constant 64-byte working set — chunks (or bounded subarray slices of an in-memory buffer) are folded into the running state with ZERO copies. `crypto.subtle` is fully removed from the model pipeline: `sha256Hex` now hashes in-memory buffers in 4 MiB subarray slices (`src/models/checksum.ts`), which bounds `ModelStore.load`'s per-read re-verification too (AC-DL-L4) without any API change.
  - **Streaming downloader** (`src/models/downloader.ts`): the body is streamed chunk-by-chunk into ONE preallocated `Uint8Array(totalBytes)` — no chunks array, no `concat` (AC-DL-L2). The SHA-256 is computed incrementally AS the chunks arrive; verification still happens before any byte is returned. Resume (HTTP Range/206) folds the prefix into the SAME incremental hash, so the digest covers the complete file (AC-DL-L3 resume). Unknown/lying `totalBytes` grow the buffer geometrically instead of accumulating (pathological-path correctness is tested). New `downloadWithDigest()` returns `{ data, sha256 }`; `download()` is an unchanged-signature wrapper. New optional `Downloader(defaultFetchFn)` constructor arg (tests/embedders; per-call `opts.fetchFn` still wins; global fetch remains the production default).
  - **Atomic publish without the extra copies** (`src/models/installer.ts`, `src/models/store.ts`): `ModelStore.doInstall` uses `downloadWithDigest` and hands the ALREADY-VERIFIED streamed digest to `AtomicInstaller.install(..., { verifiedSha256 })`. With it, the publish phase writes `partial:` → publishes the SAME in-memory buffer under `pack:` → deletes `partial:` — the full `put(partial)` → `get(partial)` → re-hash → `put(final)` cycle is gone. Pre-publish verification is preserved (AC-DL-L3): the streamed bytes were checksum-verified before install() was ever called, any post-download corruption is still caught by `ModelStore.load`'s per-read re-verification + corrupt-eviction, and callers WITHOUT a verified digest (all existing test fakes, any future caller) keep the legacy read-back-and-verify path byte-for-byte.
  - **Not needed / unchanged:** single-flight install registry, quota error mapping, cleanupAborted, AC-9/AC-14/AC-15 semantics — all preserved; `VITE_LLM_MT` flag path and the pipeline untouched.
- **Files Changed:**
  - New: `src/models/sha256.ts` (IncrementalSha256), `tests/download-streaming.test.ts` (21 tests).
  - Modified: `src/models/downloader.ts` (streaming + incremental digest + downloadWithDigest), `src/models/checksum.ts` (sliced incremental sha256Hex/verifyChecksum), `src/models/installer.ts` (verifiedSha256 fast publish), `src/models/store.ts` (streaming download → verified digest → installer).
- **Tests Added & Executed:**
  - 21 new tests (`tests/download-streaming.test.ts`): NIST FIPS 180-4 vectors (incl. million-'a'); **cross-check against `crypto.subtle.digest` and the node-crypto oracle** (random buffers, block/padding boundary lengths 1–4097, >2-slice input); chunked updates at odd boundaries; byte-exact chunked assembly with progress; verified digest == whole-file oracle; resume digest correctness; unknown (0) and lying totalBytes growth paths; corrupted/truncated stream → retryable CHECKSUM_MISMATCH; abort mid-stream → retryable NETWORK_OFFLINE; fast publish with ZERO cache read-backs (counting cache); wrong verifiedSha256 → legacy full verification rejects; legacy no-opts path unchanged; quota on publish → STORAGE_QUOTA_EXCEEDED + partial cleanup; ModelStore end-to-end streaming install (spy installer asserts the verified digest flows through), abort leaves no partial/pack residue, corrupt-eviction non-regression, legacy fake downloaders still work.
  - **`npm test` → 36 files, 408/408 passed** (387 existing + 21 new; all AC-9/AC-10/AC-14/AC-15, single-flight, resume, corrupt-eviction suites stay green). `npm run lint` ✅ · `npm run typecheck` ✅ · `npm run build` ✅.
  - AC-DL-L1 (no on-device jetsam) is inherently device-verified — the heap math is: peak = exactly one `totalBytes` buffer (~484 MB) vs ~1.45 GB before.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/47 (DRAFT; AC-DL-L1 device checklist in the PR body)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
