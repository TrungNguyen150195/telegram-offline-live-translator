/**
 * Typed wrapper around the Telegram Web App SDK (AC-1, AC-16).
 *
 * The SDK script (https://telegram.org/js/telegram-web-app.js) is loaded in
 * index.html before the app bundle. This module only adapts it; all logic is
 * testable against the injected interfaces below.
 */

export interface TelegramWebApp {
  ready(): void;
  expand(): void;
  readonly initData: string;
  readonly version: string;
  readonly colorScheme: 'light' | 'dark';
  onEvent(event: TelegramWebAppEvent, handler: () => void): void;
  offEvent(event: TelegramWebAppEvent, handler: () => void): void;
}

export type TelegramWebAppEvent =
  | 'viewportChanged'
  | 'themeChanged'
  | 'backButtonClicked'
  | 'applicationWillResignActive'
  | 'applicationDidEnterForeground';

export interface BackgroundingHooks {
  /** Fires when the app goes to the background / user switches chats (AC-16). */
  onBackground(): void;
  /** Fires when the user returns (AC-16 resume path). */
  onForeground(): void;
}

type TelegramGlobal = { Telegram?: { WebApp?: TelegramWebApp } };

export function getTelegramWebApp(): TelegramWebApp | null {
  return (window as unknown as TelegramGlobal).Telegram?.WebApp ?? null;
}

/**
 * Initialize the Mini App shell: MUST call ready() early (AC-1) and expand().
 * Returns initData (may be an empty string in dev/browser mode).
 */
export function initTelegramApp(): { webApp: TelegramWebApp | null; initData: string } {
  const webApp = getTelegramWebApp();
  if (!webApp) return { webApp: null, initData: '' };
  webApp.ready();
  webApp.expand();
  return { webApp, initData: webApp.initData ?? '' };
}

/**
 * Backgrounding detection (AC-16). Telegram iOS fires applicationWillResignActive /
 * applicationDidEnterForeground; document visibilitychange is the portable fallback.
 */
export function registerBackgroundingHooks(
  webApp: TelegramWebApp | null,
  hooks: BackgroundingHooks,
): () => void {
  const onVis = () => {
    if (document.visibilityState === 'hidden') hooks.onBackground();
    else hooks.onForeground();
  };
  document.addEventListener('visibilitychange', onVis);
  webApp?.onEvent('applicationWillResignActive', hooks.onBackground);
  webApp?.onEvent('applicationDidEnterForeground', hooks.onForeground);
  return () => {
    document.removeEventListener('visibilitychange', onVis);
    webApp?.offEvent('applicationWillResignActive', hooks.onBackground);
    webApp?.offEvent('applicationDidEnterForeground', hooks.onForeground);
  };
}
