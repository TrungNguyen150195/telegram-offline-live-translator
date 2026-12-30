/**
 * AC-14: the offline banner is non-blocking and dismissible — dismissing it
 * must not interrupt the session (it only clears the flag). Headless UI test
 * (happy-dom), following the repo's vitest patterns with real logic mocked
 * behind interfaces.
 *
 * @vitest-environment happy-dom
 */
import { describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { OfflineBanner } from '../src/app/components';

describe('OfflineBanner (AC-14 dismissible offline banner)', () => {
  function mount(onDismiss: () => void): { container: HTMLElement; button: HTMLButtonElement } {
    const container = document.createElement('div');
    document.body.appendChild(container);
    render(<OfflineBanner onDismiss={onDismiss} />, container);
    const button = container.querySelector('button') as HTMLButtonElement;
    return { container, button };
  }

  it('renders the offline copy with a Dismiss affordance', () => {
    const { container, button } = mount(() => undefined);
    expect(container.textContent).toContain('Offline — running with cached models');
    expect(container.textContent).toContain('no cloud calls');
    expect(button.textContent).toBe('Dismiss');
    container.remove();
  });

  it('tapping Dismiss clears the banner without interrupting the session', () => {
    const onDismiss = vi.fn();
    const { container, button } = mount(onDismiss);
    button.click(); // dismiss is a pure flag-clear: no session stop, no reload
    expect(onDismiss).toHaveBeenCalledTimes(1);
    container.remove();
  });

  it('banner is announced politely (non-blocking status, not an alert)', () => {
    const { container } = mount(() => undefined);
    const region = container.querySelector('[role="status"]') as HTMLElement;
    expect(region.getAttribute('aria-live')).toBe('polite');
    container.remove();
  });
});
