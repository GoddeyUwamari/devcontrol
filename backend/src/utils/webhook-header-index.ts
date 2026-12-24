/**
 * Matching clearSecrets header names to the stored webhook header names
 * (alert settings, alert-config.controller.ts).
 *
 * The input sanitizer encodes the clearSecrets strings (`'` arrives as
 * `&#x27;`) but never object keys, so stored names keep those characters: a
 * stored name is removed by a clear of the name as stored or once encoded the
 * same way. Two stored names that encode the same are both removed, so
 * neither is left behind. Matching is exact and case-sensitive.
 *
 * A module of its own so tests can count how the controller uses it.
 */
import { sanitizeString } from '../middleware/sanitizer';

/**
 * Which stored header names each clearSecrets header name removes. Built once
 * per save, and each entry is taken out when used (takeHeaderNames), so a save
 * costs one pass over the stored names plus one lookup per clear path, and
 * walks each stored name at most twice however the clear paths repeat.
 */
export function headerNameIndex(headers: Record<string, unknown>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const add = (name: string, stored: string) => {
    const names = index.get(name);
    if (names) names.push(stored);
    else index.set(name, [stored]);
  };
  for (const stored of Object.keys(headers)) {
    add(stored, stored);
    const encoded = sanitizeString(stored);
    if (encoded !== stored) add(encoded, stored);
  }
  return index;
}

/**
 * The stored header names `name` removes, taken out of `index`: a later clear
 * of the same name finds nothing left to walk. One key can hold many stored
 * names (every mix of `'` and a literal `&#x27;` encodes the same), so
 * walking it again for each repeat of a path would cost names x repeats.
 */
export function takeHeaderNames(index: Map<string, string[]>, name: string): string[] {
  const names = index.get(name);
  if (!names) return [];
  index.delete(name);
  return names;
}
