/**
 * One-time per-language variant-pack offer policy (issue #14, AC-5).
 *
 * The offer (issue #10 consent flow) for the next per-speaker voice pack
 * (`tts-<lang>-2`) must fire EXACTLY ONCE per language, only after a SECOND
 * distinct speaker label has actually been voiced (single-speaker users are
 * never prompted), and never re-offer after a decline — the pitch/
 * length-scale fallback (issue #11, AC-9) keeps working regardless.
 *
 * Pure decision logic — no DOM, no storage; the caller owns persistence and
 * the banner. Injectable + headless-testable.
 */
export class VariantOfferPolicy {
  /** Languages whose one-time offer has already been shown (or declined). */
  private readonly offered = new Set<string>();

  /**
   * Whether the variant-pack offer should be shown for `lang` right now.
   * True only when a second distinct speaker was voiced (`secondSpeakerVoiced`)
   * and this language's one-time offer has not been used yet. Call this ONCE
   * per offer decision — it does not itself consume the one-time slot (the
   * caller decides via {@link markOffered} when the banner is actually shown).
   */
  shouldOffer(lang: string, secondSpeakerVoiced: boolean): boolean {
    return secondSpeakerVoiced && !this.offered.has(lang);
  }

  /** Consume the one-time slot for `lang` (call when the offer is shown). */
  markOffered(lang: string): void {
    this.offered.add(lang);
  }

  /** True when the language's offer was already consumed (tests/telemetry). */
  wasOffered(lang: string): boolean {
    return this.offered.has(lang);
  }
}

/**
 * Offer gate (issue #17, AC-2/AC-3): the variant offer is shown only while
 * the variant pack is NOT already installed (`variantVoices` counts the
 * installed voice models for the language — >= 2 means the -2 pack is in).
 * Pure decision; callers own the policy's one-time slot consumption.
 */
export function shouldOfferVariantPack(variantVoices: number, alreadyOffered: boolean): boolean {
  return variantVoices < 2 && !alreadyOffered;
}
