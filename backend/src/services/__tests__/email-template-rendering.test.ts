/**
 * Every email template, compiled from disk the way EmailService and
 * WeeklyAISummaryJob compile it, renders to exactly the same bytes as when the
 * hashes below were recorded (handlebars 4.7.9). A change of the template
 * engine or of a template shows up here as a changed hash.
 *
 * Each template renders twice: every variable set to a value with HTML
 * special characters (so every {{#if}} branch is taken and escaping is
 * pinned), and every variable empty (so every {{#if}} branch is skipped).
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Handlebars from 'handlebars';

const TEMPLATES_DIR = path.join(__dirname, '..', '..', 'templates');

const PINNED_SHA256: Record<string, { filled: string; empty: string }> = {
  'founder-alert-email.html': {
    filled: '62db1f6972860adbb5469b6dbe339906ad9e86ef88b5b6765a8de28acf427745',
    empty: 'cbf998f2c3a2722049fdcdfcea8f8d4b7076dfe71375545ad3f88b95595d0149',
  },
  'invitation-email.html': {
    filled: '72ba6bec7fdc0db07529fd58ee465b335960f5b76e2a295eaf2834de0851e0ca',
    empty: '16d7062bbb4a4acd721f808fa873daecaca56857a1ce6ebbceaa0779cf31d3bc',
  },
  'password-reset-email.html': {
    filled: 'd1d56322ea96f77be847c6cf8327f00769fd95c740da194e8c1cf902e6d3f621',
    empty: '01bc92a77381952008c8860c43021c500813ad2176485d618c7c0bd80fc5cea2',
  },
  'payment-failed-email.html': {
    filled: '9b5c3db86369de96f8e105a5a61f9014cb0392fd86dddc4923934fdc6a0a19b6',
    empty: '36334c304520e1db40865ecf38b87fe418a5a527ccf74d6825beb338af7beef2',
  },
  'verification-email.html': {
    filled: '01f8718ca1a4694c93ef4cff28233f6583ba2985e4de3e312c0e8a247e422603',
    empty: '9ed8470341e602ea82507dbf362b322bd1f1518a2bc52b7ce418fc2710cf77a0',
  },
  'weekly-summary-email.html': {
    // Executive brief (founder-approved Nov 17): table layout, tiles, attention items, footer provenance.
    filled: '3644c8565565130b3e81ca7bec11292c168898e46b759c956776f1ce69af1692',
    empty: '2f24852f361794a9764a77b0ee113459737b3ace9c986d639388239c64dd5ef8',
  },
};

/** The names a template reads: {{name}} and {{#if name}}. */
function variablesOf(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(/{{\s*(?:#if\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*}}/g)) names.add(match[1]);
  return [...names].sort();
}

function render(filename: string, valueFor: (name: string) => string): string {
  const source = fs.readFileSync(path.join(TEMPLATES_DIR, filename), 'utf-8');
  const data = Object.fromEntries(variablesOf(source).map((name) => [name, valueFor(name)]));
  return Handlebars.compile(source)(data);
}

const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

describe('rendered email templates', () => {
  it('covers every template on disk', () => {
    expect(fs.readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith('.html')).sort()).toEqual(Object.keys(PINNED_SHA256));
  });

  it.each(Object.keys(PINNED_SHA256))('%s renders byte for byte as recorded', (filename) => {
    const filled = render(filename, (name) => `<b>&"'\`= ${name}`);
    const empty = render(filename, () => '');

    expect(filled).not.toContain('{{');
    expect(filled).toContain('&lt;b&gt;&amp;&quot;&#x27;&#x60;&#x3D; ');
    expect({ filename, filled: sha256(filled), empty: sha256(empty) }).toEqual({ filename, ...PINNED_SHA256[filename] });
  });

  it('founder-alert-email.html shows each value in its own row, and the optional rows only when set', () => {
    const values: Record<string, string> = {
      heading: 'Example heading',
      time: '2026-01-02T03:04:05Z',
      connection: 'first connection',
      minutesSinceSignup: '30',
      workspaceName: 'Example Workspace',
      email: 'customer@example.com',
      emailDomain: 'example.com',
      plan: 'free',
      campaign: 'none recorded',
      campaignSource: 'example-news',
      campaignMedium: 'email',
      campaignName: 'launch-week',
      referringSite: 'news.example.com',
      landingPage: '/pricing',
      verified: 'no',
      orgId: 'example-organization-id',
    };
    const rowsOf = (html: string) => [...html.matchAll(/<tr><th>(.*?)<\/th><td>(.*?)<\/td><\/tr>/g)].map(([, label, value]) => [label, value]);
    const beforeCampaign = [
      ['Workspace', 'Example Workspace'],
      ['Email', 'customer@example.com'],
      ['Email domain', 'example.com'],
      ['Plan', 'free'],
    ];
    const afterCampaign = [
      ['Email verified', 'no'],
      ['Organization ID', 'example-organization-id'],
    ];

    const full = render('founder-alert-email.html', (name) => values[name]);
    expect(full).toContain('<h1>Example heading</h1>');
    expect(rowsOf(full)).toEqual([
      ['Time (UTC)', '2026-01-02T03:04:05Z'],
      ['Connection', 'first connection'],
      ['Minutes since signup', '30'],
      ...beforeCampaign,
      ['Campaign', 'none recorded'],
      ['Campaign source', 'example-news'],
      ['Campaign medium', 'email'],
      ['Campaign name', 'launch-week'],
      ['Referring site', 'news.example.com'],
      ['Landing page', '/pricing'],
      ...afterCampaign,
    ]);

    const optional = [
      'connection',
      'minutesSinceSignup',
      'campaign',
      'campaignSource',
      'campaignMedium',
      'campaignName',
      'referringSite',
      'landingPage',
    ];
    const withoutOptional = render('founder-alert-email.html', (name) => (optional.includes(name) ? '' : values[name]));
    expect(rowsOf(withoutOptional)).toEqual([['Time (UTC)', '2026-01-02T03:04:05Z'], ...beforeCampaign, ...afterCampaign]);
  });
});
