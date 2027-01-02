/**
 * Text saved through the backend's input sanitizer, as it was typed.
 *
 * sanitizeString (backend/src/middleware/sanitizer.ts) replaces exactly five
 * characters in request bodies before they are stored, always with these
 * spellings, unchanged since the sanitizer was added (2026-01-01):
 */
const SANITIZER_ENTITIES: Readonly<Record<string, string>> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
  '&#x2F;': '/',
};

const SANITIZER_ENTITY = /&(?:lt|gt|quot|#x27|#x2F);/g;

/** The characters the sanitizer never leaves in a value it has handled. */
const RAW_CHARACTER = /[<>"'/]/;

/**
 * Undoes that encoding, in one pass, and nothing else:
 *
 * - A value holding any of the five characters as they are never went through
 *   the sanitizer (rows older than it, or written directly), so it is returned
 *   unchanged, entities included.
 * - Any other entity ("&amp;", "&#39;", "&#x2f;", "&nbsp;") or malformed one
 *   ("&lt") is something the sanitizer cannot have produced: it is what the
 *   user typed, and stays.
 *
 * Limit: the sanitizer does not encode "&", so a user who typed one of the
 * five spellings themselves ("&lt;") left the same stored value as one who
 * typed the character ("<"). No reader can tell them apart; both read "<".
 *
 * The result is plain text and can contain markup. Render it as text (React
 * children, a CSV cell, a PDF string), never as HTML.
 */
export function decodeSanitizedText<T extends string | null | undefined>(value: T): T | string {
  if (typeof value !== 'string' || RAW_CHARACTER.test(value)) return value;
  return value.replace(SANITIZER_ENTITY, (entity) => SANITIZER_ENTITIES[entity]);
}

/** Whether two texts are one value once the sanitizer has stored them: see the limit above. */
export function sameOnceSaved(a: string, b: string): boolean {
  const asRead = (text: string) => text.replace(SANITIZER_ENTITY, (entity) => SANITIZER_ENTITIES[entity]);
  return a === b || asRead(a) === asRead(b);
}
