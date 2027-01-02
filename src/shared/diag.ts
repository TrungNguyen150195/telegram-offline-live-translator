/**
 * [diag] Lightweight on-screen diagnostics for device debugging (issue #46).
 * The overlay is rendered in App when the diag flag is on (?diag=1), showing
 * the recent model-gate events on the phone screen itself.
 */

const buffer: string[] = [];
const listeners = new Set<(lines: string[]) => void>();

let lastLine = '';
try {
  lastLine = localStorage.getItem('diag-last') ?? '';
} catch { /* private mode */ }

// One-time storage reset (issue #46 device QA): earlier crashed attempts may
// have left a corrupt IndexedDB state; wipe it once on upgrade.
try {
  if (localStorage.getItem('diag-db-reset') !== 'v2') {
    localStorage.setItem('diag-db-reset', 'v2');
    indexedDB.deleteDatabase('model-packs-v1');
  }
} catch { /* private mode */ }

export function diagLog(message: string): void {
  const line = `${new Date().toISOString().slice(11, 23)} ${message}`;
  // TEMP instrumented: mirror every diag line to the console so the USB
  // console bridge (devicectl --console) sees it, not just the overlay.
  console.log(`[diag] ${line}`);
  buffer.push(line);
  if (buffer.length > 8) buffer.shift();
  lastLine = line;
  try {
    localStorage.setItem('diag-last', `${line}`);
  } catch { /* private mode */ }
  for (const fn of [...listeners]) fn([...buffer]);
}

/** The most recent diag line (survives reloads) for boot-time display. */
export function getLastDiagLine(): string {
  return lastLine;
}

export function getDiagLines(): string[] {
  return [...buffer];
}

export function subscribeDiag(fn: (lines: string[]) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
