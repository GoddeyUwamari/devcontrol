/**
 * The Launch stack link (AWS connect PR D2): the server switch, the template
 * configuration checks, the documented quick-create URL, and log lines that
 * name variables but never values. Pure; no AWS, no network. Placeholders only.
 */
import fs from 'fs';
import path from 'path';
import {
  buildLaunchStackUrl,
  isTemplateUrlFor,
  launchStackFor,
  launchStackStateLine,
  readLaunchStackConfig,
  resetLaunchStackWarnings,
} from '../launch-stack';

const TEMPLATE_URL = 'https://template-bucket.s3.us-east-1.amazonaws.com/cloudformation/devcontrol-role/v1/devcontrol-role.v1.json';
const EXTERNAL_ID = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
/** One table for the server rule and the page's rule (D2 review L-4). */
const TEMPLATE_URL_TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '__tests__', 'fixtures', 'launch-stack-template-urls.json'), 'utf8')) as {
  cases: Array<{ label: string; url: string; version: string; accepted: boolean }>;
};
const VALID = {
  CONNECT_LAUNCH_STACK_ENABLED: 'true',
  CONNECT_TEMPLATE_URL: TEMPLATE_URL,
  CONNECT_TEMPLATE_VERSION: '1',
} as unknown as NodeJS.ProcessEnv;

let warn: jest.SpyInstance;
beforeEach(() => {
  resetLaunchStackWarnings();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** The query string inside the console URL's fragment, parsed the way a browser would. */
function fragmentParams(url: string): URLSearchParams {
  const fragment = new URL(url).hash;
  return new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1));
}

describe('LS1 the quick-create link (documented format)', () => {
  it('is exactly the documented form for us-east-1', () => {
    expect(launchStackFor(EXTERNAL_ID, VALID)).toEqual({
      url: 'https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review'
        + '?templateURL=https%3A%2F%2Ftemplate-bucket.s3.us-east-1.amazonaws.com%2Fcloudformation%2Fdevcontrol-role%2Fv1%2Fdevcontrol-role.v1.json'
        + `&stackName=DevControl&param_ExternalId=${EXTERNAL_ID}&param_RoleName=DevControlRole`,
      templateVersion: '1',
      templateUrl: TEMPLATE_URL,
    });
  });

  it('uses us-east-1 when the Region is unset or exactly us-east-1 (D2-D7)', () => {
    const link = launchStackFor(EXTERNAL_ID, { ...VALID, CONNECT_LAUNCH_STACK_REGION: 'us-east-1' })!;
    expect(link).toEqual(launchStackFor(EXTERNAL_ID, VALID));
    const url = new URL(link.url);
    expect(url.hostname).toBe('us-east-1.console.aws.amazon.com');
    expect(url.pathname).toBe('/cloudformation/home');
    expect(url.searchParams.get('region')).toBe('us-east-1');
  });

  it.each(['eu-west-2', 'us-west-2', 'us-gov-west-1', 'cn-north-1', 'US-EAST-1', ' us-east-1', 'us-east-1 ', ''])(
    'any other Region (%j) turns the link off with the Region warning (review L-3)',
    (region) => {
      expect(launchStackFor(EXTERNAL_ID, { ...VALID, CONNECT_LAUNCH_STACK_REGION: region })).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toBe('[connect] Launch stack is off: invalid or missing CONNECT_LAUNCH_STACK_REGION');
    }
  );

  it('builds the same link through the pure builder', () => {
    expect(buildLaunchStackUrl({ region: 'us-east-1', templateUrl: TEMPLATE_URL, externalId: EXTERNAL_ID })).toBe(launchStackFor(EXTERNAL_ID, VALID)!.url);
  });
});

describe('LS2 values survive the round trip', () => {
  it.each([EXTERNAL_ID, 'legacy+id=with,all.the@chars:a/b_c-d', 'a+b', 'x/y'])('recovers External ID %s and the template URL exactly', (externalId) => {
    const params = fragmentParams(launchStackFor(externalId, VALID)!.url);
    expect(params.get('param_ExternalId')).toBe(externalId);
    expect(params.get('templateURL')).toBe(TEMPLATE_URL);
    expect(params.get('stackName')).toBe('DevControl');
    expect(params.get('param_RoleName')).toBe('DevControlRole');
    expect([...params.keys()]).toEqual(['templateURL', 'stackName', 'param_ExternalId', 'param_RoleName']);
  });

  it('a malformed External ID gets no link', () => {
    expect(launchStackFor('bad id', VALID)).toBeNull();
  });
});

describe('LS3 off unless everything is valid', () => {
  it.each([
    ['the switch unset', { CONNECT_LAUNCH_STACK_ENABLED: undefined }],
    ['the switch "TRUE"', { CONNECT_LAUNCH_STACK_ENABLED: 'TRUE' }],
    ['the switch "1"', { CONNECT_LAUNCH_STACK_ENABLED: '1' }],
    ['the switch " true"', { CONNECT_LAUNCH_STACK_ENABLED: ' true' }],
    ['the switch "false"', { CONNECT_LAUNCH_STACK_ENABLED: 'false' }],
    ['no template URL', { CONNECT_TEMPLATE_URL: undefined }],
    ['no template version', { CONNECT_TEMPLATE_VERSION: undefined }],
    // v2 is in the manifest (PR-1b part 2) but not offerable while the offered contract is 1 (review N-4).
    ['a published version that isn\'t offered (v2)', { CONNECT_TEMPLATE_VERSION: '2' }],
    ['an unpublished version (v3)', { CONNECT_TEMPLATE_VERSION: '3' }],
    ['an inherited property as a version', { CONNECT_TEMPLATE_VERSION: 'constructor' }],
    ['a bad Region', { CONNECT_LAUNCH_STACK_REGION: 'us-east-1.evil.test' }],
    ['an empty Region', { CONNECT_LAUNCH_STACK_REGION: '' }],
    ['a GovCloud Region', { CONNECT_LAUNCH_STACK_REGION: 'us-gov-west-1' }],
    ['a China Region', { CONNECT_LAUNCH_STACK_REGION: 'cn-north-1' }],
    ['a typo-shaped Region', { CONNECT_LAUNCH_STACK_REGION: 'zz-fake-9' }],
  ])('no link with %s', (_label, change) => {
    expect(launchStackFor(EXTERNAL_ID, { ...VALID, ...change } as NodeJS.ProcessEnv)).toBeNull();
  });

  it.each(TEMPLATE_URL_TABLE.cases.map((c) => [c.label, c.version, c.accepted, c.url] as const))(
    'template URL with %s (version %s): accepted = %s',
    (_label, version, accepted, url) => {
      expect(isTemplateUrlFor(url, version)).toBe(accepted);
      if (version === '1') {
        const link = launchStackFor(EXTERNAL_ID, { ...VALID, CONNECT_TEMPLATE_URL: url });
        expect(link === null).toBe(!accepted);
      }
    }
  );

  it('the shared table covers the review cases: the version-mismatched file, empty segments, other Regions', () => {
    const urls = TEMPLATE_URL_TABLE.cases.filter((c) => !c.accepted).map((c) => c.url);
    expect(urls).toEqual(expect.arrayContaining([
      'https://template-bucket.s3.us-east-1.amazonaws.com/cloudformation/devcontrol-role/v1/devcontrol-role.v2.json',
      'https://template-bucket.s3.us-east-1.amazonaws.com/x/v1/.json',
      'https://template-bucket.s3.us-east-1.amazonaws.com/v1//x.json',
    ]));
    expect(urls.some((u) => u.includes('.s3.us-gov-west-1.'))).toBe(true);
    expect(urls.some((u) => u.includes('.s3.cn-north-1.'))).toBe(true);
    expect(urls.some((u) => u.includes('.s3.eu-west-2.'))).toBe(true);
    expect(TEMPLATE_URL_TABLE.cases.filter((c) => c.accepted).length).toBeGreaterThanOrEqual(2);
  });

  it('accepts both documented S3 forms', () => {
    expect(isTemplateUrlFor(TEMPLATE_URL, '1')).toBe(true);
    expect(isTemplateUrlFor('https://s3.us-east-1.amazonaws.com/template-bucket/cloudformation/devcontrol-role/v1/devcontrol-role.v1.json', '1')).toBe(true);
  });
});

describe('LS4 log lines name the variable, never its value', () => {
  it('warns once per distinct problem set, without the URL, the External ID or the version value', () => {
    const env = { ...VALID, CONNECT_TEMPLATE_URL: `${TEMPLATE_URL}?X-Amz-Signature=secretish` };
    launchStackFor(EXTERNAL_ID, env);
    launchStackFor(EXTERNAL_ID, env);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toBe('[connect] Launch stack is off: invalid or missing CONNECT_TEMPLATE_URL');
    expect(line).not.toContain('template-bucket');
    expect(line).not.toContain(EXTERNAL_ID);

    launchStackFor(EXTERNAL_ID, { ...VALID, CONNECT_TEMPLATE_VERSION: '9' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toBe('[connect] Launch stack is off: invalid or missing CONNECT_TEMPLATE_VERSION, CONNECT_TEMPLATE_URL');
  });

  it('does not warn when the feature is simply off', () => {
    expect(launchStackFor(EXTERNAL_ID, {} as NodeJS.ProcessEnv)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('LS5 the startup line', () => {
  it.each([
    ['nothing set', {}, '[connect] Launch stack: off'],
    ['switch "false", nothing else', { CONNECT_LAUNCH_STACK_ENABLED: 'false' }, '[connect] Launch stack: off'],
    ['template configured, switch unset', { CONNECT_TEMPLATE_URL: TEMPLATE_URL, CONNECT_TEMPLATE_VERSION: '1' }, '[connect] Launch stack: off (template v1 configured)'],
    ['ready', VALID, '[connect] Launch stack: ready (template v1)'],
    ['switch typo', { CONNECT_LAUNCH_STACK_ENABLED: 'yes' }, '[connect] Launch stack: misconfigured (CONNECT_LAUNCH_STACK_ENABLED)'],
    ['URL invalid, switch unset', { CONNECT_TEMPLATE_URL: 'http://x', CONNECT_TEMPLATE_VERSION: '1' }, '[connect] Launch stack: misconfigured (CONNECT_TEMPLATE_URL)'],
    ['switch on, nothing else', { CONNECT_LAUNCH_STACK_ENABLED: 'true' }, '[connect] Launch stack: misconfigured (CONNECT_TEMPLATE_VERSION, CONNECT_TEMPLATE_URL)'],
    ['bad Region', { ...VALID, CONNECT_LAUNCH_STACK_REGION: 'mars' }, '[connect] Launch stack: misconfigured (CONNECT_LAUNCH_STACK_REGION)'],
  ])('%s', (_label, env, line) => {
    expect(launchStackStateLine(env as NodeJS.ProcessEnv)).toBe(line);
  });

  it('never contains a configured value', () => {
    const line = launchStackStateLine({ ...VALID, CONNECT_LAUNCH_STACK_REGION: 'eu-west-2' });
    expect(line).not.toContain('template-bucket');
    expect(line).not.toContain('eu-west-2');
  });

  it('readLaunchStackConfig reads process.env by default', () => {
    expect(readLaunchStackConfig().state).toBe('off');
  });
});

describe('LS6 the configured version must implement the offered contract', () => {
  /** customer-role-template with CURRENT_TEMPLATE_VERSION (and so the offered contract) simulated. */
  function offering(version: '1' | '2', check: (template: typeof import('../customer-role-template'), launch: typeof import('../launch-stack')) => void) {
    jest.isolateModules(() => {
      jest.doMock('../customer-role-template', () => {
        const actual = jest.requireActual('../customer-role-template');
        const OFFERED_ROLE_CONTRACT = actual.CUSTOMER_ROLE_TEMPLATES[version].contractVersion;
        return {
          ...actual,
          CURRENT_TEMPLATE_VERSION: version,
          OFFERED_ROLE_CONTRACT,
          // The real function, against the simulated offered contract.
          isOfferableTemplateVersion: (v: string) => actual.isOfferableTemplateVersion(v, OFFERED_ROLE_CONTRACT),
        };
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      check(require('../customer-role-template'), require('../launch-stack'));
    });
    jest.dontMock('../customer-role-template');
  }

  it('a build offering v2 (simulated) refuses to offer template v1, and offers v2 at its own URL', () => {
    offering('2', (template, launch) => {
      expect(template.isOfferableTemplateVersion('1')).toBe(false);
      expect(template.isOfferableTemplateVersion('2')).toBe(true);
      expect(launch.launchStackFor(EXTERNAL_ID, VALID)).toBeNull();
      expect(launch.launchStackStateLine(VALID)).toBe('[connect] Launch stack: misconfigured (CONNECT_TEMPLATE_VERSION, CONNECT_TEMPLATE_URL)');
      const v2 = { ...VALID, CONNECT_TEMPLATE_VERSION: '2', CONNECT_TEMPLATE_URL: VALID.CONNECT_TEMPLATE_URL!.replace('/v1/devcontrol-role.v1.json', '/v2/devcontrol-role.v2.json') };
      expect(launch.launchStackFor(EXTERNAL_ID, v2)).not.toBeNull();
    });
  });

  it('the running build (offering v1) offers v1 and refuses the prepared v2', () => {
    expect(launchStackFor(EXTERNAL_ID, VALID)).not.toBeNull();
    const v2 = { ...VALID, CONNECT_TEMPLATE_VERSION: '2', CONNECT_TEMPLATE_URL: VALID.CONNECT_TEMPLATE_URL!.replace('/v1/devcontrol-role.v1.json', '/v2/devcontrol-role.v2.json') };
    expect(launchStackFor(EXTERNAL_ID, v2)).toBeNull();
    expect(launchStackStateLine(v2)).toBe('[connect] Launch stack: misconfigured (CONNECT_TEMPLATE_VERSION, CONNECT_TEMPLATE_URL)');
    offering('1', (template, launch) => {
      expect(template.isOfferableTemplateVersion('1')).toBe(true);
      expect(launch.launchStackFor(EXTERNAL_ID, VALID)).not.toBeNull();
    });
  });
});
