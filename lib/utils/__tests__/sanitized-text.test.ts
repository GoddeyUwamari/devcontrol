/**
 * decodeSanitizedText undoes exactly what the backend's input sanitizer does
 * to a stored string, once, and leaves every other text alone.
 */
import { describe, it, expect } from 'vitest'
import { decodeSanitizedText } from '../sanitized-text'
// The real encoder, so the two can never drift apart unnoticed.
import { sanitizeString } from '../../../backend/src/middleware/sanitizer'

const stored = sanitizeString

describe('text saved through the sanitizer reads as typed', () => {
  it.each([
    ['slash', 'Auth/JWT', 'Auth&#x2F;JWT'],
    ['quotes', `O'Brien's "main" path`, 'O&#x27;Brien&#x27;s &quot;main&quot; path'],
    ['angle brackets', 'a < b > c', 'a &lt; b &gt; c'],
    ['script', '<script>alert("x")</script>', '&lt;script&gt;alert(&quot;x&quot;)&lt;&#x2F;script&gt;'],
    ['event handler', `<img src=x onerror='alert(1)'>`, '&lt;img src=x onerror=&#x27;alert(1)&#x27;&gt;'],
    ['all five, repeated', `<>"'/<>"'/`, '&lt;&gt;&quot;&#x27;&#x2F;'.repeat(2)],
    ['ampersands', 'R&D && ops', 'R&D && ops'],
    ['plain text', 'reads orders → émis 你好', 'reads orders → émis 你好'],
  ])('%s', (_label, typed, encoded) => {
    expect(stored(typed)).toBe(encoded)
    expect(decodeSanitizedText(encoded)).toBe(typed)
  })
})

describe('entity text the user typed stays', () => {
  it.each([
    '&amp;', '&amp;lt;', '&amp;#x2F;', '&nbsp;', '&copy;', '&apos;',
    // Other spellings of the same characters: the sanitizer never writes them.
    '&#39;', '&#47;', '&#x2f;', '&#X2F;', '&#x3C;', '&LT;', '&Quot;',
  ])('%s', (typed) => {
    expect(decodeSanitizedText(stored(typed))).toBe(typed)
  })

  it('beside encoded characters, only those are decoded', () => {
    const typed = 'use &amp; for "&" in <a>, not &#39;'
    expect(decodeSanitizedText(stored(typed))).toBe(typed)
  })

  it.each(['&lt', '&#x2F', '&#x;', '& lt;', '&;', '&', '&&#x2', 'lt;', '&#x2F &lt'])('malformed: %s', (typed) => {
    expect(decodeSanitizedText(stored(typed))).toBe(typed)
  })

  it('known limit: the five exact spellings, typed, are stored like the character and read as it', () => {
    expect(stored('&lt;')).toBe(stored('<'))
    expect(decodeSanitizedText(stored('&lt;'))).toBe('<')
  })
})

describe('text that never went through the sanitizer is unchanged', () => {
  it.each(['Auth/JWT uses &#x2F; in URLs', `it's &lt;b&gt;`, '<b>&quot;</b>'])('%s', (raw) => {
    expect(decodeSanitizedText(raw)).toBe(raw)
  })
})

describe('one level only', () => {
  it.each([
    ['&amp;lt;b&amp;gt;', '&amp;lt;b&amp;gt;'],
    ['&amp;amp;&#x2F;', '&amp;amp;/'],
    ['&&#x23;x2F;', '&&#x23;x2F;'],
  ])('%s -> %s', (encoded, expected) => {
    expect(decodeSanitizedText(encoded)).toBe(expected)
  })
})

it('no description stays no description', () => {
  expect(decodeSanitizedText(undefined)).toBeUndefined()
  expect(decodeSanitizedText(null)).toBeNull()
  expect(decodeSanitizedText('')).toBe('')
})
