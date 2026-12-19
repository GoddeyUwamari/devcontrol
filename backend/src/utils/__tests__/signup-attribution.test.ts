/**
 * The server-side check of a signup's campaign attribution. The register
 * endpoint is public, so the input here is whatever anyone cares to send.
 */
import { attributionFromEventProperties, parseSignupAttribution } from '../signup-attribution';

const FULL = {
  source: 'example-news',
  medium: 'email',
  campaign: 'launch-week',
  referrerHost: 'news.example.com',
  landingPath: '/pricing',
};
const STORED = {
  utm_source: 'example-news',
  utm_medium: 'email',
  utm_campaign: 'launch-week',
  referrer_host: 'news.example.com',
  landing_path: '/pricing',
};

describe('parseSignupAttribution', () => {
  it('maps the five fields to their stored names', () => {
    expect(parseSignupAttribution(FULL)).toEqual(STORED);
  });

  it('reads a landing path whose slashes the global sanitizer has encoded, and decodes nothing else', () => {
    expect(parseSignupAttribution({ ...FULL, landingPath: '&#x2F;docs&#x2F;getting-started' })).toEqual({
      ...STORED,
      landing_path: '/docs/getting-started',
    });
    expect(parseSignupAttribution({ ...FULL, landingPath: '&#x2F;a&lt;b' })).not.toHaveProperty('landing_path');
    expect(parseSignupAttribution({ ...FULL, campaign: 'a&#x2F;b' })).not.toHaveProperty('utm_campaign');
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'utm_source=example-news'],
    ['a number', 7],
    ['a boolean', true],
    ['an array', [FULL]],
    ['an empty object', {}],
    ['a referrer and path without a campaign tag', { referrerHost: 'news.example.com', landingPath: '/pricing' }],
    ['only invalid campaign tags', { ...FULL, source: '<b>', medium: '', campaign: 'jane@example.com' }],
    ['the stored names instead of the request names', STORED],
  ])('%s: no attribution', (_label, input) => {
    expect(parseSignupAttribution(input)).toBeUndefined();
  });

  it.each([
    ['a number', 5],
    ['null', null],
    ['an array', ['example-news']],
    ['an object', { toString: () => 'example-news' }],
  ])('a campaign tag that is %s is dropped, the rest kept', (_label, source) => {
    const { utm_source: _dropped, ...rest } = STORED;
    expect(parseSignupAttribution({ ...FULL, source })).toEqual(rest);
  });

  it('never passes an extra key through, and never reads an inherited one', () => {
    expect(parseSignupAttribution({ ...FULL, tier: 'enterprise', token: 'x', utm_content: 'lead-1', at: 1 })).toEqual(STORED);
    const inherited = Object.create({ campaign: 'inherited' });
    inherited.source = 'example-news';
    expect(parseSignupAttribution(inherited)).toEqual({ utm_source: 'example-news' });
  });

  describe('value rules (the same as lib/attribution/first-touch.ts)', () => {
    const source = (value: string) => parseSignupAttribution({ medium: 'email', source: value })?.utm_source;
    const host = (value: string) => parseSignupAttribution({ medium: 'email', referrerHost: value })?.referrer_host;
    const landing = (value: string) => parseSignupAttribution({ medium: 'email', landingPath: value })?.landing_path;

    it('keeps the allowed characters, trims, keeps 100 characters and drops 101 whole', () => {
      expect(source('Example News_2026.a~b+c-d')).toBe('Example News_2026.a~b+c-d');
      expect(source('  example-news  ')).toBe('example-news');
      expect(source('a'.repeat(100))).toBe('a'.repeat(100));
      expect(source('a'.repeat(101))).toBeUndefined();
      expect(landing(`/${'a'.repeat(99)}`)).toBe(`/${'a'.repeat(99)}`);
      expect(landing(`/${'a'.repeat(100)}`)).toBeUndefined();
    });

    it.each(['jane@example.com', '<b>x</b>', '50%', '"quoted"', "it's", 'a/b', 'a\nb', 'a\u0000b', 'caf\u00e9', 'a&b', '{{x}}', ' '])(
      'drops the tag %j',
      (value) => expect(source(value)).toBeUndefined()
    );

    it.each(['192.0.2.10', '[2001:db8::1]', '2001:db8::1', 'intranet', 'News.Example.com', 'news.example.com:8443', 'https://news.example.com', 'news..example', '-a.example', 'a_b.example', `${'a'.repeat(60)}.${'b'.repeat(40)}.example`])(
      'drops the referrer host %j',
      (value) => expect(host(value)).toBeUndefined()
    );

    it.each(['news.example.com', 'xn--caf-dma.example', 'a.co'])('keeps the referrer host %j', (value) => expect(host(value)).toBe(value));

    it.each(['pricing', '/pricing?token=x', '/pricing#x', '/a b', '/jane@example.com', '/%2e%2e', 'https://example.com/', '/a.b'])(
      'drops the landing path %j',
      (value) => expect(landing(value)).toBeUndefined()
    );

    it('answers quickly on a long hostile host', () => {
      const started = Date.now();
      expect(host(`${'a-'.repeat(50_000)}!`)).toBeUndefined();
      expect(host(`${'a'.repeat(99)}!`)).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(500);
    });
  });
});

describe('attributionFromEventProperties', () => {
  it('reads the stored names and leaves the tier behind', () => {
    expect(attributionFromEventProperties({ tier: 'free', ...STORED })).toEqual(STORED);
  });

  it.each([
    ['a workspace that signed up without a campaign', { tier: 'free' }],
    ['no signup event (null)', null],
    ['no signup event (undefined)', undefined],
  ])('%s: none', (_label, properties) => {
    expect(attributionFromEventProperties(properties)).toBeUndefined();
  });

  it('checks stored values again', () => {
    expect(attributionFromEventProperties({ ...STORED, utm_campaign: '<script>', referrer_host: '192.0.2.10' })).toEqual({
      utm_source: 'example-news',
      utm_medium: 'email',
      landing_path: '/pricing',
    });
  });
});
