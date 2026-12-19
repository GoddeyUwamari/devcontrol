/**
 * First-touch capture in the browser: what is saved, what never is, that the
 * first campaign wins for 90 days, and that storage trouble never surfaces.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIRST_TOUCH_MAX_AGE_MS,
  FIRST_TOUCH_STORAGE_KEY,
  captureFirstTouch,
  clearFirstTouch,
  readFirstTouch,
} from "../first-touch";

const NOW = new Date("2026-12-19T12:00:00Z").getTime();
const DAY = 24 * 60 * 60 * 1000;

let referrer = "";

function visit(path: string, from = "") {
  window.history.replaceState(null, "", path);
  referrer = from;
  captureFirstTouch();
}

const stored = () => localStorage.getItem(FIRST_TOUCH_STORAGE_KEY);
const record = () => JSON.parse(stored() as string);
const campaignUrl = (campaign: string, path = "/pricing") =>
  `${path}?utm_source=example-news&utm_medium=email&utm_campaign=${campaign}`;

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.spyOn(document, "referrer", "get").mockImplementation(() => referrer);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("what is saved", () => {
  it("the five fields and the capture time, nothing more", () => {
    visit(campaignUrl("launch-week"), "https://news.example.com/");

    expect(record()).toEqual({
      v: 1,
      source: "example-news",
      medium: "email",
      campaign: "launch-week",
      referrerHost: "news.example.com",
      landingPath: "/pricing",
      at: NOW,
    });
  });

  it("one campaign tag is enough, and a missing referrer is simply absent", () => {
    visit("/?utm_campaign=launch-week");
    expect(record()).toEqual({ v: 1, campaign: "launch-week", landingPath: "/", at: NOW });
  });

  it.each([
    ["no query at all", "/pricing"],
    ["other parameters only", "/pricing?ref=abc&gclid=xyz&utm_content=a&utm_term=b"],
    ["empty tags", "/pricing?utm_source=&utm_medium=%20&utm_campaign="],
    ["only invalid tags", "/pricing?utm_source=%3Cb%3E&utm_campaign=jane%40example.com"],
    ["tags in the fragment", "/pricing#utm_source=example-news"],
    ["upper-case tag names", "/pricing?UTM_SOURCE=example-news"],
  ])("a visit with %s saves nothing, whatever the referrer", (_label, path) => {
    visit(path, "https://www.search.example/");
    expect(stored()).toBeNull();
  });

  it("nothing else from the link or the referrer, wherever it appears", () => {
    visit(
      "/pricing?token=SECRET1&code=SECRET2&email=SECRET3&gclid=SECRET4&utm_content=SECRET5&utm_term=SECRET6&utm_id=SECRET7&utm_source=example-news#access_token=SECRET8",
      "https://user:SECRET9@news.example.com:8443/SECRET10?q=SECRET11#SECRET12"
    );
    expect(record()).toEqual({ v: 1, source: "example-news", referrerHost: "news.example.com", landingPath: "/pricing", at: NOW });
    expect(JSON.stringify({ ...localStorage })).not.toContain("SECRET");
  });
});

describe("referrer host", () => {
  it.each([
    ["our own site", `http://${window.location.hostname}/blog`],
    ["our own site with www", `http://www.${window.location.hostname}/blog`],
    ["an IPv4 address", "http://192.0.2.10/page"],
    ["an IPv6 address", "http://[2001:db8::1]/page"],
    ["a single-label host", "http://intranet/page"],
    ["an app, not a website", "android-app://com.example.mail/"],
    ["not a URL", "not a url"],
    ["over 100 characters", `https://${"a".repeat(60)}.${"b".repeat(40)}.example/`],
  ])("%s is dropped, the campaign kept", (_label, from) => {
    visit(campaignUrl("launch-week"), from);
    expect(record().campaign).toBe("launch-week");
    expect(record()).not.toHaveProperty("referrerHost");
  });
});

describe("value rules", () => {
  const source = (value: string) => {
    localStorage.clear();
    visit(`/?utm_medium=email&utm_source=${encodeURIComponent(value)}`);
    return record().source;
  };

  it("keeps the allowed characters and the case, trims the ends", () => {
    expect(source("Example News_2026.a~b+c-d")).toBe("Example News_2026.a~b+c-d");
    expect(source("  example-news  ")).toBe("example-news");
  });

  it("keeps 100 characters and drops 101 whole, never cut short", () => {
    expect(source("a".repeat(100))).toBe("a".repeat(100));
    expect(source("a".repeat(101))).toBeUndefined();
  });

  it.each(["jane@example.com", "<b>x</b>", "50%", `"quoted"`, "it's", "a/b", "a\nb", "a\u0000b", "caf\u00e9", "\u6d4b\u8bd5", "a&b", "{{x}}"])(
    "drops %j",
    (value) => {
      expect(source(value)).toBeUndefined();
    }
  );

  it("takes the first of a repeated tag", () => {
    visit("/?utm_source=first&utm_source=second");
    expect(record().source).toBe("first");
  });

  it("drops a landing path outside its rule, the campaign kept", () => {
    visit("/a%40b?utm_source=example-news");
    expect(record()).toEqual({ v: 1, source: "example-news", at: NOW });
  });
});

describe("the first campaign wins for 90 days", () => {
  it("is 90 days", () => {
    expect(FIRST_TOUCH_MAX_AGE_MS).toBe(90 * DAY);
  });

  it("a second campaign, and an untagged visit, leave the record byte for byte unchanged", () => {
    visit(campaignUrl("first"), "https://one.example.com/");
    const before = stored();

    vi.setSystemTime(NOW + 10 * DAY);
    visit(campaignUrl("second", "/tour"), "https://two.example.com/");
    expect(stored()).toBe(before);

    visit("/pricing");
    expect(stored()).toBe(before);
  });

  it("holds one millisecond before 90 days and is replaced at exactly 90 days", () => {
    visit(campaignUrl("first"));

    vi.setSystemTime(NOW + 90 * DAY - 1);
    visit(campaignUrl("second"));
    expect(record().campaign).toBe("first");

    vi.setSystemTime(NOW + 90 * DAY);
    visit(campaignUrl("second"));
    expect(record()).toMatchObject({ campaign: "second", at: NOW + 90 * DAY });
  });

  it("an untagged first visit does not take the place of a later campaign", () => {
    visit("/", "https://www.search.example/");
    visit(campaignUrl("first"));
    expect(record().campaign).toBe("first");
  });
});

describe("records that are not live are deleted, even on an untagged visit", () => {
  const valid = { v: 1, source: "example-news", at: NOW - DAY };
  it.each([
    ["expired", JSON.stringify({ ...valid, at: NOW - 90 * DAY })],
    ["dated in the future", JSON.stringify({ ...valid, at: NOW + 1 })],
    ["without a date", JSON.stringify({ v: 1, source: "example-news" })],
    ["with a text date", JSON.stringify({ ...valid, at: String(NOW - DAY) })],
    ["of another version", JSON.stringify({ ...valid, v: 2 })],
    ["without a valid campaign tag", JSON.stringify({ v: 1, source: "<b>", landingPath: "/", at: NOW - DAY })],
    ["not JSON", "{"],
    ["JSON null", "null"],
    ["a JSON array", "[]"],
  ])("%s", (_label, raw) => {
    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, raw);
    visit("/pricing");
    expect(stored()).toBeNull();

    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, raw);
    expect(readFirstTouch()).toBeUndefined();
    expect(stored()).toBeNull();
  });
});

describe("readFirstTouch and clearFirstTouch", () => {
  it("reads the five fields only: not the version, the date, or anything added to the record", () => {
    localStorage.setItem(
      FIRST_TOUCH_STORAGE_KEY,
      JSON.stringify({ v: 1, source: "example-news", landingPath: "/tour", medium: "<b>", token: "x", at: NOW - DAY })
    );
    expect(readFirstTouch()).toEqual({ source: "example-news", landingPath: "/tour" });
  });

  it("is undefined with nothing stored, and after clearing", () => {
    expect(readFirstTouch()).toBeUndefined();
    visit(campaignUrl("first"));
    expect(readFirstTouch()).toMatchObject({ campaign: "first" });
    clearFirstTouch();
    expect(stored()).toBeNull();
    expect(readFirstTouch()).toBeUndefined();
  });
});

describe("storage trouble", () => {
  it.each(["getItem", "setItem", "removeItem"] as const)("%s throwing: no function throws and nothing is logged", (method) => {
    const logs = (["log", "warn", "error", "info", "debug"] as const).map((level) => vi.spyOn(console, level));
    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, "{");
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });

    expect(() => visit(campaignUrl("first"))).not.toThrow();
    expect(() => readFirstTouch()).not.toThrow();
    expect(readFirstTouch()).toBeUndefined();
    expect(() => clearFirstTouch()).not.toThrow();
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });
});
