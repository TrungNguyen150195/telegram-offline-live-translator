// Issue #14 — one-time per-language variant-pack offer policy (AC-5):
// fires once per language, only when a second distinct speaker was voiced,
// never re-offers after being shown/declined. Pure logic, headless.
import { describe, expect, it } from 'vitest';
import { VariantOfferPolicy } from '../src/speech/variantOffer';

describe('VariantOfferPolicy (issue #14, AC-5)', () => {
  it('offers once per language; the offer does not repeat (one-time)', () => {
    const policy = new VariantOfferPolicy();
    expect(policy.wasOffered('vi')).toBe(false);
    expect(policy.shouldOffer('vi', true)).toBe(true);
    policy.markOffered('vi');
    expect(policy.shouldOffer('vi', true)).toBe(false); // never re-offers
    expect(policy.wasOffered('vi')).toBe(true);
  });

  it('a second distinct speaker is required: single-speaker sessions are never prompted', () => {
    const policy = new VariantOfferPolicy();
    expect(policy.shouldOffer('vi', false)).toBe(false);
  });

  it('each language has its own one-time slot', () => {
    const policy = new VariantOfferPolicy();
    policy.markOffered('vi');
    expect(policy.shouldOffer('de', true)).toBe(true); // de unaffected
    expect(policy.shouldOffer('vi', true)).toBe(false);
  });
});
