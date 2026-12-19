/**
 * Google Analytics never receives a user ID, an email address or a workspace
 * (organization) ID. The Privacy Policy's Google Analytics paragraph was
 * approved on that basis (growth PR-B, Dec 19 2026), so a failure here means
 * new data would reach Google: do not just update the pinned values. If the
 * new data identifies a person or a workspace, the policy wording has to be
 * approved again first.
 *
 * What is sent is pinned exactly, rather than checked for forbidden names,
 * so that an identifier under any other name fails too:
 *   1. what actually reaches GA's queue when the app's senders run;
 *   2. every call in lib/gtag.ts, including on paths 1 does not take;
 *   3. every use of lib/gtag elsewhere, with its arguments (trackPurchase and
 *      trackLeadConverted accept an organization ID; no caller may pass one);
 *   4. no other way to reach GA, in the frontend or the backend.
 *
 * Page addresses are covered by lib/__tests__/gtag-redaction.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { importsOf, ROOT, SOURCE_FILES } from "@/app/__tests__/surface-scope";

const GTAG = "lib/gtag.ts";
const FRONTEND = [...SOURCE_FILES, "middleware.ts"];
const BACKEND = readdirSync(join(ROOT, "backend/src"), { recursive: true, encoding: "utf8" })
  .map((path) => `backend/src/${path.split("\\").join("/")}`)
  .filter((path) => /\.(ts|js|html)$/.test(path) && !path.includes("__tests__/"));

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Every syntax node of a file. Comments are not nodes. */
function nodes(file: string): { node: ts.Node; source: ts.SourceFile }[] {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: { node: ts.Node; source: ts.SourceFile }[] = [];
  const visit = (node: ts.Node) => {
    out.push({ node, source });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

describe("1. what reaches Google Analytics", () => {
  const w = window as unknown as Record<string, unknown>;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_GA_ENABLED", "true");
    window.history.replaceState(null, "", "/pricing");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of ["gtag", "dataLayer", "ga-disable-G-Q799EVB9BT"]) delete w[key];
    window.history.replaceState(null, "", "/");
  });

  it("is exactly this, with every sender called the way the app calls it", async () => {
    const ga = await import("@/lib/gtag");
    const at = (path: string) => `${window.location.origin}${path}`;

    ga.initGa();
    window.history.replaceState(null, "", "/connect-aws");
    ga.sendPageView();
    ga.trackLeadQualified("aws_connect");
    ga.trackPurchase(0, "pro");
    ga.trackLeadConverted();

    // toEqual treats a key whose value is undefined as absent: nothing is sent for it.
    const sent = (w.dataLayer as ArrayLike<unknown>[]).map((entry) => Array.from(entry));
    expect(sent).toEqual([
      ["js", expect.any(Date)],
      ["config", "G-Q799EVB9BT", { send_page_view: false, page_location: at("/pricing"), page_referrer: "" }],
      ["set", { page_location: at("/pricing"), page_referrer: "" }],
      ["event", "page_view", { page_location: at("/pricing"), page_referrer: "" }],
      ["set", { page_location: at("/connect-aws"), page_referrer: at("/pricing") }],
      ["event", "page_view", { page_location: at("/connect-aws"), page_referrer: at("/pricing") }],
      ["set", { page_location: at("/connect-aws") }],
      ["event", "qualify_lead", { plan_type: "aws_connect", page_location: at("/connect-aws") }],
      ["set", { page_location: at("/connect-aws") }],
      ["event", "purchase", { value: 0, currency: "USD", plan_type: "pro", page_location: at("/connect-aws") }],
      ["set", { page_location: at("/connect-aws") }],
      ["event", "close_convert_lead", { currency: "USD", page_location: at("/connect-aws") }],
    ]);
  });

  it("has no sender the test above does not call", async () => {
    expect(Object.keys(await import("@/lib/gtag")).sort()).toEqual([
      "GA_TRACKING_ID",
      "gaPageLocation",
      "initGa",
      "isGaEnabled",
      "sendPageView",
      "trackEvent",
      "trackLeadConverted",
      "trackLeadQualified",
      "trackPurchase",
      "urlCarriesCredentials",
    ]);
  });
});

describe("2. lib/gtag.ts", () => {
  it("makes exactly these calls to gtag, trackEvent and the queue", () => {
    const calls = nodes(GTAG).flatMap(({ node, source }) => {
      if (!ts.isCallExpression(node)) return [];
      return /(^|\.)(gtag|trackEvent|dataLayer\.push)$/.test(node.expression.getText(source)) ? [oneLine(node.getText(source))] : [];
    });
    expect(calls).toEqual([
      "gtag('set', { page_location, page_referrer })",
      "gtag('event', 'page_view', { page_location, page_referrer })",
      "w.dataLayer.push(arguments)",
      "gtag('js', new Date())",
      "gtag('config', GA_TRACKING_ID, { send_page_view: false, page_location: gaPageLocation(window.location.href), page_referrer: gaPageLocation(document.referrer), })",
      "gtag('set', { page_location })",
      "gtag('event', eventName, { ...parameters, page_location })",
      "trackEvent('close_convert_lead', { org_id: orgId, currency: 'USD', })",
      "trackEvent('qualify_lead', { plan_type: planType, })",
      "trackEvent('purchase', { value, currency: 'USD', plan_type: planType, org_id: orgId, })",
    ]);
  });
});

describe("3. the callers of lib/gtag", () => {
  /** How a file uses what it imports from lib/gtag: the import itself, then each use (a call in full). */
  function uses(file: string): string[] {
    const all = nodes(file);
    const imports = all.filter(
      ({ node }) => ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /(^|\/)gtag$/.test(node.moduleSpecifier.text)
    );
    const inImport = (node: ts.Node) => imports.some((i) => node.pos >= i.node.pos && node.end <= i.node.end);
    const names = new Set(all.flatMap(({ node }) => (ts.isImportSpecifier(node) && inImport(node) ? [node.name.text] : [])));
    return [
      ...imports.map(({ node, source }) => oneLine((node as ts.ImportDeclaration).importClause?.getText(source) ?? "")),
      ...all.flatMap(({ node, source }) => {
        if (!ts.isIdentifier(node) || !names.has(node.text) || inImport(node)) return [];
        const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
        return [oneLine((called ? node.parent : node).getText(source))];
      }),
    ];
  }

  it("are these files, passing only a plan name, a plan tier or fixed text", () => {
    const callers = FRONTEND.filter((file) => importsOf(file).includes(GTAG));
    expect(Object.fromEntries(callers.map((file) => [file, uses(file)]))).toEqual({
      "app/(app)/billing/success/page.tsx": [
        "{ trackPurchase, trackLeadConverted }",
        "trackPurchase(0, subscription.tier || 'pro_monthly')",
        "trackLeadConverted()",
      ],
      "app/(app)/connect-aws/ConnectSetup.tsx": ["{ trackLeadQualified }", "trackLeadQualified('aws_connect')"],
      "app/(app)/settings/billing/upgrade/page.tsx": ["{ trackLeadQualified }", "trackLeadQualified(plan.name)"],
      "components/analytics/ga-page-views.tsx": ["{ sendPageView }", "sendPageView()"],
      "components/analytics/site-analytics.tsx": ["{ GA_TRACKING_ID, initGa, isGaEnabled }", "initGa()", "isGaEnabled()", "GA_TRACKING_ID"],
    });
  });
});

describe("4. there is no other way to Google Analytics", () => {
  it("scans both source trees", () => {
    expect(FRONTEND).toContain(GTAG);
    expect(FRONTEND.length).toBeGreaterThan(100);
    expect(BACKEND).toContain("backend/src/server.ts");
    expect(BACKEND.length).toBeGreaterThan(100);
  });

  it("only lib/gtag.ts names gtag or its queue", () => {
    const naming = FRONTEND.filter((file) => {
      const text = read(file);
      if (text.includes("dataLayer")) return true;
      return (
        text.includes("gtag") &&
        nodes(file).some(({ node }) => (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && (node.text === "gtag" || /\bgtag\s*\(/.test(node.text)))
      );
    });
    expect(naming).toEqual([GTAG]);
  });

  it("nothing uses GA's server API, its user fields or another GA package", () => {
    const other = /google-analytics\.com|\/mp\/collect|user_properties|['"](react-ga|ga-4-react|@next\/third-parties)/;
    expect([...FRONTEND, ...BACKEND].filter((file) => other.test(read(file)))).toEqual([]);
  });
});
