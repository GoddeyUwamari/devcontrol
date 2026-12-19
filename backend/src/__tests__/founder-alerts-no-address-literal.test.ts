/**
 * The founder-alert recipient comes only from SIGNUP_ALERT_EMAIL_TO: no
 * email address is written in the files that build or send the alert (this
 * repository is public). Test files are not scanned; they use example.com.
 */
import fs from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..');
const GUARDED_FILES = ['services/founder-alerts.service.ts', 'utils/mask-email.ts', 'templates/founder-alert-email.html'];

const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

describe('founder alerts: no email address literal', () => {
  it('the pattern finds an address (the guard is not vacuous)', () => {
    expect('send to someone@example.com now'.match(ADDRESS)).toEqual(['someone@example.com']);
    expect("const to = 'ops+alerts@mail.example.co';".match(ADDRESS)).toEqual(['ops+alerts@mail.example.co']);
  });

  it.each(GUARDED_FILES)('%s holds no email address and no mailto: link', (file) => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    expect(source.match(ADDRESS) ?? []).toEqual([]);
    expect(source).not.toMatch(/mailto:/i);
  });

  it('the recipient is read from SIGNUP_ALERT_EMAIL_TO', () => {
    const source = fs.readFileSync(path.join(SRC, 'services/founder-alerts.service.ts'), 'utf8');
    expect(source).toContain("FOUNDER_ALERT_RECIPIENT_ENV = 'SIGNUP_ALERT_EMAIL_TO'");
    expect(source).toContain('process.env[FOUNDER_ALERT_RECIPIENT_ENV]');
  });
});
