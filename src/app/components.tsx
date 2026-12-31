/** Presentational components (AC-5..AC-10 UI surfaces). */
import type { Caption, LangPair } from '../shared/types';
import { SUPPORTED_PAIRS } from '../shared/languages';
import { MAX_SPEAK_RATE, MIN_SPEAK_RATE, SPEAK_RATE_STEP, formatSpeechRate } from '../speech/speechRate';

export function CaptionsView({ captions }: { captions: Caption[] }) {
  if (captions.length === 0) {
    return <p class="hint">Speak to see live captions…</p>;
  }
  return (
    <ul class="captions">
      {captions.map((c) => (
        <li key={c.id} class={c.isPartial ? 'partial' : ''}>
          {/* Diarized speaker label (issue #11, AC-2): shown on partial AND
              final lines; absent when diarization is off/unassigned (AC-4). */}
          {c.speakerId != null && <span class="speaker">Speaker {c.speakerId}</span>}
          {c.sourceText}
          {/* Provisional (streaming) translation of the still-partial text
              (issue #8, AC-PT-1): dimmed/italic, replaced in place by the
              final translation when the segment closes. */}
          {c.provisionalTranslation != null && c.translatedText === null && (
            <span class="translation provisional">{c.provisionalTranslation}</span>
          )}
          {c.translatedText !== null && <span class="translation">{c.translatedText}</span>}
        </li>
      ))}
    </ul>
  );
}

/**
 * Non-blocking, dismissible offline banner (AC-14): shown when the session
 * runs from cached packs without network; dismissible without interrupting
 * the session.
 */
export function OfflineBanner({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div class="banner offline" role="status" aria-live="polite">
      <span>Offline — running with cached models. Captions keep working; no cloud calls.</span>{' '}
      <button class="link" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

/**
 * One-click neural-voice download offer (issue #9, AC-NTTS-2): shown when
 * TTS is enabled but the tts-<lang> pack for the current target language is
 * missing. After the download, subsequent speaks use the neural voice.
 */
export function NeuralVoiceOffer({
  bytes,
  onDownload,
}: {
  bytes: number;
  onDownload: () => void;
}) {
  return (
    <div class="banner info" role="status">
      🗣️ Natural (neural) voice available for the target language —{' '}
      <button class="link" onClick={onDownload}>
        Download neural voice (~{(bytes / (1024 * 1024)).toFixed(0)} MB)
      </button>
    </div>
  );
}

/**
 * Ask-before-download consent banner (issue #10, AC-DL-1..4): shown where a
 * download WOULD begin (session start / pair switch with missing packs).
 * Same pattern as NeuralVoiceOffer — no modal. Download confirms, Cancel
 * skips (no download, no state change).
 */
export function DownloadConsent({
  packIds,
  totalBytes,
  onDownload,
  onCancel,
}: {
  packIds: string[];
  totalBytes: number;
  onDownload: () => void;
  onCancel: () => void;
}) {
  return (
    <div class="banner info" role="alertdialog" aria-label="Download language packs">
      <span>
        This needs {packIds.length} model pack{packIds.length === 1 ? '' : 's'} (
        {packIds.join(', ')}) — ~{(totalBytes / (1024 * 1024)).toFixed(0)} MB. Download now?
      </span>{' '}
      <button class="link" onClick={onDownload}>
        Download
      </button>{' '}
      <button class="link" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

/**
 * Variant voice-pack offer (issue #14, AC-5): shown ONCE per language after
 * a second distinct speaker label was voiced. Download installs the extra
 * per-speaker voice (tts-<lang>-2); "Not now" declines — the pitch/
 * length-scale fallback (issue #11, AC-9) keeps working either way.
 */
export function VariantVoiceOffer({
  onDownload,
  onDecline,
}: {
  onDownload: () => void;
  onDecline: () => void;
}) {
  return (
    <div class="banner info" role="status" aria-live="polite">
      <span>🎙️ Download an extra voice for clearer speaker distinction?</span>{' '}
      <button class="link" onClick={onDownload}>
        Download
      </button>{' '}
      <button class="link" onClick={onDecline}>
        Not now
      </button>
    </div>
  );
}

export function LanguageSelector({
  pair,
  enabled,
  onSelect,
}: {
  pair: LangPair;
  enabled: boolean;
  onSelect: (pair: LangPair) => void;
}) {
  return (
    <div class="selector" role="radiogroup" aria-label="Language pair">
      {SUPPORTED_PAIRS.map((p) => (
        <button
          key={p}
          role="radio"
          aria-checked={p === pair}
          class={p === pair ? 'active' : ''}
          disabled={!enabled}
          onClick={() => onSelect(p)}
        >
          {p}
        </button>
      ))}
    </div>
  );
}

export function StoragePanel({
  bytes,
  onClear,
}: {
  bytes: number;
  onClear: () => void;
}) {
  return (
    <p class="storage">
      Cached models: {(bytes / (1024 * 1024)).toFixed(1)} MB{' '}
      <button class="link" onClick={onClear}>
        Clear cached models
      </button>
    </p>
  );
}

/**
 * "Speak translations" toggle (issue #7, AC-TTS-1). Accessible toggle button;
 * state lives in the Speaker (persisted via localStorage, speech.v1).
 */
export function SpeechToggle({
  on,
  onToggle,
}: {
  on: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <button
      class={on ? 'tts-toggle on' : 'tts-toggle'}
      aria-pressed={on}
      aria-label={on ? 'Speak translations: on' : 'Speak translations: off'}
      title="Speak translations aloud (Web Speech API, offline)"
      onClick={() => onToggle(!on)}
    >
      {on ? '🔊' : '🔇'} Speak translations
    </button>
  );
}

/**
 * "Identify speakers" toggle (issue #11, decision D1): persisted under the
 * dedicated diarization.v1 key, default ON. When OFF, captions render with
 * no speaker label and TTS speaks with a single voice (AC-4).
 */
export function DiarizationToggle({
  on,
  onToggle,
}: {
  on: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <button
      class={on ? 'diarization-toggle on' : 'diarization-toggle'}
      aria-pressed={on}
      aria-label={on ? 'Identify speakers: on' : 'Identify speakers: off'}
      title="Label each speaker (Speaker 1, 2, …) and give each a distinct voice — all on-device"
      onClick={() => onToggle(!on)}
    >
      {on ? '👥' : '👤'} Identify speakers
    </button>
  );
}

/**
 * Speech-speed slider (issue #18, AC-1): sits next to the speech/diarization
 * toggles, shows the current value (e.g. "1.3x"), range 1.0x-2.0x step 0.05,
 * disabled while speech is OFF. Applies on the NEXT speak only (no cancel /
 * restart of in-flight audio — enforced by the speakers, not the UI).
 */
export function SpeechRateSlider({
  rate,
  disabled,
  onChange,
}: {
  rate: number;
  disabled: boolean;
  onChange: (rate: number) => void;
}) {
  return (
    <label class="rate-control">
      <span aria-hidden="true">🐢</span>
      <input
        type="range"
        min={MIN_SPEAK_RATE}
        max={MAX_SPEAK_RATE}
        step={SPEAK_RATE_STEP}
        value={rate}
        disabled={disabled}
        aria-label="Speech speed"
        onInput={(e) => {
          const value = Number.parseFloat((e.target as HTMLInputElement).value);
          if (Number.isFinite(value)) onChange(value);
        }}
      />
      <span class="rate-value" role="status">{formatSpeechRate(rate)}</span>
      <span aria-hidden="true">🐇</span>
    </label>
  );
}
