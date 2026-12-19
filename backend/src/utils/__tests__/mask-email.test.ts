import { maskEmail, REDACTED_EMAIL } from '../mask-email';

describe('maskEmail', () => {
  it('keeps the first character of the local part and the domain', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
  });

  it('a one-character local part shows none of it', () => {
    expect(maskEmail('j@example.com')).toBe('***@example.com');
  });

  it('a two-character local part shows only its first character', () => {
    expect(maskEmail('jd@example.com')).toBe('j***@example.com');
  });

  it('hides a plus alias with the rest of the local part', () => {
    expect(maskEmail('jane+campaign-7@example.com')).toBe('j***@example.com');
  });

  it('lowercases the domain and keeps subdomains', () => {
    expect(maskEmail('Jane@Mail.Example.COM')).toBe('J***@mail.example.com');
  });

  it.each([
    ['no @', 'jane.example.com'],
    ['empty local part', '@example.com'],
    ['empty domain', 'jane@'],
    ['two @', 'jane@doe@example.com'],
    ['domain without a dot', 'jane@localhost'],
    ['whitespace', 'jane doe@example.com'],
    ['a newline (log injection)', 'jane@example.com\n[FounderAlert] sent'],
    ['a display-name form', 'Jane <jane@example.com>'],
    ['a domain with a bad character', 'jane@exa_mple.com'],
    ['a domain ending in a dot', 'jane@example.com.'],
    ['a local part over 64 characters', `${'a'.repeat(65)}@example.com`],
    ['an empty string', ''],
  ])('malformed input (%s) gives the redaction marker and never echoes the input', (_label, input) => {
    const masked = maskEmail(input);
    expect(masked).toBe(REDACTED_EMAIL);
    expect(masked).not.toContain('jane');
    expect(masked).not.toContain('example');
  });

  it.each([[undefined], [null], [42], [{ email: 'jane@example.com' }], [['jane@example.com']]])(
    'a non-string (%p) gives the redaction marker',
    (input) => {
      expect(maskEmail(input)).toBe(REDACTED_EMAIL);
    }
  );
});
