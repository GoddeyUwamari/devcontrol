/**
 * Campaign attribution sent with a signup (growth PR-B): the one place that
 * decides what may be stored in the signup_completed event's properties and
 * shown in the founder alerts.
 *
 * The register endpoint is public, so the input can be anything. Only five
 * named fields are read; each must be a string that matches its rule after
 * trimming, or it is dropped (never cut short, never an error). Without one
 * valid campaign tag there is no attribution. The values are still the
 * visitor's claim: checked for shape, not for truth. Never log them.
 *
 * The browser applies the same rules before saving (lib/attribution/
 * first-touch.ts): keep the two in step.
 */

const MAX_LENGTH = 100;
const TAG = /^[A-Za-z0-9._~+\- ]+$/;
/** A dotted hostname whose last label starts with a letter: never an IP address. */
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
const PATH = /^\/[A-Za-z0-9/_-]*$/;

/** Keyed as stored in the event's properties. */
export type SignupAttribution = {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  referrer_host?: string;
  landing_path?: string;
};

interface FieldRule {
  /** The key in the event's properties. */
  field: keyof SignupAttribution;
  /** The key in the register request's `attribution`. */
  requestKey: string;
  rule: RegExp;
}

const FIELDS: readonly FieldRule[] = [
  { field: 'utm_source', requestKey: 'source', rule: TAG },
  { field: 'utm_medium', requestKey: 'medium', rule: TAG },
  { field: 'utm_campaign', requestKey: 'campaign', rule: TAG },
  { field: 'referrer_host', requestKey: 'referrerHost', rule: HOSTNAME },
  { field: 'landing_path', requestKey: 'landingPath', rule: PATH },
];

function pick(input: unknown, keyOf: (entry: FieldRule) => string): SignupAttribution | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const attribution: SignupAttribution = {};
  for (const entry of FIELDS) {
    const key = keyOf(entry);
    // Own properties only: a "__proto__" key in the body must not supply a value.
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const raw = (input as Record<string, unknown>)[key];
    if (typeof raw !== 'string') continue;
    // sanitizerMiddleware has already turned every "/" in the body into
    // "&#x2F;"; undo exactly that, for the one field that contains slashes.
    const value = (entry.field === 'landing_path' ? raw.replace(/&#x2F;/g, '/') : raw).trim();
    if (value.length <= MAX_LENGTH && entry.rule.test(value)) attribution[entry.field] = value;
  }
  return attribution.utm_source || attribution.utm_medium || attribution.utm_campaign ? attribution : undefined;
}

/** The `attribution` member of a register request body, checked. Never throws. */
export function parseSignupAttribution(input: unknown): SignupAttribution | undefined {
  return pick(input, (entry) => entry.requestKey);
}

/** The attribution in a stored signup_completed event's properties, checked again. Never throws. */
export function attributionFromEventProperties(properties: unknown): SignupAttribution | undefined {
  return pick(properties, (entry) => entry.field);
}
