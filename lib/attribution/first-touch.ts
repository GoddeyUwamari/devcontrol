/**
 * First-touch campaign attribution (growth PR-B), in this browser only.
 *
 * A visit whose URL carries a utm_source, utm_medium or utm_campaign tag saves
 * those tags, the referring site's hostname and the path of the page the link
 * opened in localStorage. The first campaign wins: a live record is never
 * changed. It is used for FIRST_TOUCH_MAX_AGE_MS, sent with the signup
 * request, and deleted when the signup succeeds. A visit without a valid tag
 * saves nothing.
 *
 * Nothing else is ever read into the record: no other query parameter
 * (utm_content, utm_term, gclid and credentials included), no fragment, no full
 * referrer URL. A value that does not match its rule is dropped, never cut
 * short. The server applies the same rules again and is the authority
 * (backend/src/utils/signup-attribution.ts): keep the two in step.
 *
 * The exported functions never throw: blocked or full storage means no
 * attribution, never an error, and nothing is logged.
 */

export const FIRST_TOUCH_STORAGE_KEY = "devcontrol_first_touch";
export const FIRST_TOUCH_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

const MAX_LENGTH = 100;
const TAG = /^[A-Za-z0-9._~+\- ]+$/;
/** A dotted hostname whose last label starts with a letter: never an IP address. */
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
const PATH = /^\/[A-Za-z0-9/_-]*$/;

/** What the signup request carries. */
export interface FirstTouch {
  source?: string;
  medium?: string;
  campaign?: string;
  referrerHost?: string;
  landingPath?: string;
}

const RULES: Record<keyof FirstTouch, RegExp> = {
  source: TAG,
  medium: TAG,
  campaign: TAG,
  referrerHost: HOSTNAME,
  landingPath: PATH,
};

function accepted(value: unknown, rule: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length <= MAX_LENGTH && rule.test(trimmed) ? trimmed : undefined;
}

/** The fields that pass their rule, or undefined when no campaign tag does. */
function clean(candidate: Partial<Record<keyof FirstTouch, unknown>>): FirstTouch | undefined {
  const touch: FirstTouch = {};
  for (const field of Object.keys(RULES) as (keyof FirstTouch)[]) {
    const value = accepted(candidate[field], RULES[field]);
    if (value !== undefined) touch[field] = value;
  }
  return touch.source || touch.medium || touch.campaign ? touch : undefined;
}

/** The hostname of an http(s) referrer on another site; undefined otherwise. */
function externalReferrerHost(): string | undefined {
  let url: URL;
  try {
    url = new URL(document.referrer);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const site = (host: string) => host.replace(/^www\./, "");
  return site(url.hostname) === site(window.location.hostname) ? undefined : url.hostname;
}

/** The stored record if it is valid and under 90 days old; anything else is deleted. */
function liveRecord(now: number): FirstTouch | undefined {
  const raw = window.localStorage.getItem(FIRST_TOUCH_STORAGE_KEY);
  if (raw === null) return undefined;
  let touch: FirstTouch | undefined;
  try {
    const record = JSON.parse(raw);
    const age = now - record.at;
    if (record.v === 1 && typeof record.at === "number" && age >= 0 && age < FIRST_TOUCH_MAX_AGE_MS) {
      touch = clean(record);
    }
  } catch {
    // Not a record of ours: deleted below.
  }
  if (!touch) window.localStorage.removeItem(FIRST_TOUCH_STORAGE_KEY);
  return touch;
}

/** Saves this visit as the first touch if it carries a campaign tag and no live record exists. */
export function captureFirstTouch(): void {
  try {
    const now = Date.now();
    if (liveRecord(now)) return;
    const params = new URLSearchParams(window.location.search);
    const touch = clean({
      source: params.get("utm_source"),
      medium: params.get("utm_medium"),
      campaign: params.get("utm_campaign"),
      referrerHost: externalReferrerHost(),
      landingPath: window.location.pathname,
    });
    if (touch) {
      window.localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify({ v: 1, ...touch, at: now }));
    }
  } catch {
    // Storage unavailable: no attribution.
  }
}

/** The live first touch for the signup request, or undefined. */
export function readFirstTouch(): FirstTouch | undefined {
  try {
    return liveRecord(Date.now());
  } catch {
    return undefined;
  }
}

/** Deletes the record (after a successful signup). */
export function clearFirstTouch(): void {
  try {
    window.localStorage.removeItem(FIRST_TOUCH_STORAGE_KEY);
  } catch {
    // Storage unavailable: nothing to delete.
  }
}
