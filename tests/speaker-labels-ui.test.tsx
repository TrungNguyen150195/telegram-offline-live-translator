// Issue #11 — caption speaker-label rendering (AC-2, AC-4, AC-17) and the
// diarization toggle UI. Headless happy-dom, same pattern as the other
// component tests (offlineBanner / provisional-translation).
/** @vitest-environment happy-dom */
import { describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import type { VNode } from 'preact';
import { CaptionsView, DiarizationToggle } from '../src/app/components';
import type { Caption } from '../src/shared/types';

function caption(overrides: Partial<Caption>): Caption {
  return {
    id: 's1',
    sourceText: 'hallo welt',
    translatedText: 'hello world',
    isPartial: false,
    pair: 'de->en',
    generation: 0,
    ...overrides,
  };
}

function mount<P>(vnode: VNode<P>): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  render(vnode, container);
  return container;
}

describe('CaptionsView speaker labels (issue #11, AC-2)', () => {
  it('renders "Speaker N" alongside the source text on FINAL captions', () => {
    const c = mount(
      h(CaptionsView, {
        captions: [caption({ speakerId: 2 })],
      }),
    );
    const label = c.querySelector('.speaker');
    expect(label?.textContent).toBe('Speaker 2');
    expect(c.textContent).toContain('hallo welt');
    expect(c.textContent).toContain('hello world');
    c.remove();
  });

  it('renders the label on PARTIAL captions too (AC-2)', () => {
    const c = mount(
      h(CaptionsView, {
        captions: [
          caption({
            id: 's2',
            sourceText: 'guten',
            translatedText: null,
            provisionalTranslation: 'good',
            isPartial: true,
            speakerId: 3,
          }),
        ],
      }),
    );
    const label = c.querySelector('li.partial .speaker');
    expect(label?.textContent).toBe('Speaker 3');
    // the provisional-translation rendering (AC-PT-1) is untouched
    expect(c.querySelector('.translation.provisional')?.textContent).toBe('good');
    c.remove();
  });

  it('renders NO label when speakerId is null (diarization OFF — AC-4/AC-17)', () => {
    const c = mount(
      h(CaptionsView, {
        captions: [caption({ speakerId: null }), caption({ id: 's2', sourceText: 'x' })],
      }),
    );
    expect(c.querySelectorAll('.speaker')).toHaveLength(0);
    expect(c.textContent).toContain('hallo welt'); // captions unchanged otherwise
    c.remove();
  });

  it('shows distinct labels for distinct speakers in one transcript', () => {
    const c = mount(
      h(CaptionsView, {
        captions: [caption({ id: 'a', speakerId: 1 }), caption({ id: 'b', speakerId: 2, sourceText: 'hi' })],
      }),
    );
    const labels = [...c.querySelectorAll('.speaker')].map((el) => el.textContent);
    expect(labels).toEqual(['Speaker 1', 'Speaker 2']);
    c.remove();
  });
});

describe('DiarizationToggle (issue #11, D1)', () => {
  it('renders pressed state and fires the toggle callback', async () => {
    let next: boolean | null = null;
    const c = mount(h(DiarizationToggle, { on: true, onToggle: (n) => (next = n) }));
    const button = c.querySelector('button')!;
    expect(button.getAttribute('aria-pressed')).toBe('true');
    (button as HTMLButtonElement).click();
    expect(next).toBe(false);
    c.remove();
  });

  it('off state is announced accessibly', () => {
    const c = mount(h(DiarizationToggle, { on: false, onToggle: () => undefined }));
    const button = c.querySelector('button')!;
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe('Identify speakers: off');
    c.remove();
  });
});
