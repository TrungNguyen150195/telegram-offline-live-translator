/** Pack ids required for a language pair (AC-14: derived offline, no fetch). */
import type { LangPair } from '../shared/types';

export function requiredPackIds(pair: LangPair): string[] {
  const [from, to] = pair.split('->') as ['de' | 'en' | 'vi', 'de' | 'en' | 'vi'];
  return [`tinyasr-${from}`, `bergamot-${from}-${to}`];
}
