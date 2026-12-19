/**
 * The Cookie and Privacy Policy wording the founder approved with campaign
 * attribution (growth PR-B), as the pages render it. The behaviour it
 * describes is covered in lib/attribution, lib/contexts and the backend's
 * auth-signup-attribution suite: if that behaviour changes, this wording has
 * to be approved again, not only edited.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import CookiePolicyPage from "../legal/cookies/page";
import PrivacyPolicyPage from "../legal/privacy/page";
import { FIRST_TOUCH_MAX_AGE_MS } from "@/lib/attribution/first-touch";

const clean = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

/** Every paragraph of the rendered page, as text. */
function paragraphs(page: React.ReactElement): string[] {
  const { container } = render(page);
  return [...container.querySelectorAll("p")].map((p) => clean(p.textContent));
}

describe("Cookie Policy", () => {
  it.each([
    [
      "analytics",
      "These cookies help us understand how users interact with the DevControl platform. We use this data in aggregate to identify which features are most used, where users encounter difficulty, and how to improve the product. We use Google Analytics to collect this data.",
    ],
    [
      "what is recorded",
      "We also record which campaign brought you to us. If you arrive through a link with campaign tags, such as a link in one of our emails, we save the campaign source, medium and name from that link, the domain of the website you came from (if your browser shares it), and the path of the page that link opened. We do not save any other part of the link or the full address of the page you came from. This information is kept in your browser's local storage, not in a cookie, and other websites cannot read it. We use it only to understand which campaigns bring new customers, not to follow you across other websites.",
    ],
    [
      "how long",
      "We use this information for up to 90 days. If you arrive through another campaign link during that time, we keep the first one. After 90 days we stop using it, and we delete it the next time you visit our public website or sign-up page. If you create an account, we save it with your workspace and delete it from your browser. The copy saved with your workspace is kept as described in the Data Retention section of our Privacy Policy.",
    ],
    [
      "how to clear it",
      "Campaign information is kept in your browser's local storage. You can delete it at any time by clearing the site data for getdevcontrol.com in your browser settings. Clearing site data also signs you out of DevControl. It does not remove campaign information already saved with your workspace. To ask us to delete that, email support@getdevcontrol.com .",
    ],
  ])("%s", (_label, approved) => {
    const normal = (s: string) => s.replace(/ \.$/, ".");
    expect(paragraphs(<CookiePolicyPage />).map(normal)).toContain(normal(approved));
  });

  it("no longer says analytics data is not linked to your identity", () => {
    expect(paragraphs(<CookiePolicyPage />).join(" ")).not.toMatch(/not linked to/i);
  });

  it("the deletion contact is a mail link", () => {
    const { container } = render(<CookiePolicyPage />);
    expect(container.querySelector('a[href="mailto:support@getdevcontrol.com"]')?.textContent?.trim()).toBe("support@getdevcontrol.com");
  });
});

describe("Privacy Policy", () => {
  it.each([
    [
      "usage data",
      "Usage data. We collect data about how you interact with the platform, including pages visited, features used, and session duration. This helps us improve the product and detect anomalies. If you arrived through a link with campaign tags, we also collect the campaign source, medium and name, the domain of the website you came from (if your browser shares it), and the path of the page that link opened. We save this with your workspace when you create an account, and use it to understand which campaigns bring new customers.",
    ],
    [
      "Google Analytics",
      "Google Analytics measures how visitors use our website and application. Google receives the pages you view, the campaign tags in links you follow to our website, certain actions such as starting an AWS connection or a plan change, and information your browser sends, such as your IP address and device type.",
    ],
    [
      "Resend",
      "Resend delivers account emails, such as email verification, password resets, workspace invitations and weekly summaries. Resend receives the recipient's email address and the content of each email. It also delivers notices to our own team about new accounts and AWS connections, which can include your email address, workspace name and campaign information.",
    ],
    [
      "retention",
      "Campaign information in your browser is used for up to 90 days, as described in our Cookie Policy. If you create an account, the copy saved with your workspace is kept and deleted with your account data.",
    ],
  ])("%s", (_label, approved) => {
    expect(paragraphs(<PrivacyPolicyPage />)).toContain(approved);
  });
});

describe("both policies", () => {
  it("state the lifetime the code uses", () => {
    expect(FIRST_TOUCH_MAX_AGE_MS / (24 * 60 * 60 * 1000)).toBe(90);
  });

  it("carry the same new date", () => {
    const date = (page: React.ReactElement) => paragraphs(page).find((p) => p.startsWith("Last updated"));
    expect(date(<CookiePolicyPage />)).toBe(date(<PrivacyPolicyPage />));
    expect(date(<CookiePolicyPage />)).not.toBe("Last updated April 4, 2026");
  });

  it.each([
    ["cookies", <CookiePolicyPage key="cookies" />],
    ["privacy", <PrivacyPolicyPage key="privacy" />],
  ])("%s: no go-live placeholder is left, on the page or in its source", (name, page) => {
    const placeholder = /\[[^\]]*GO-LIVE[^\]]*\]/i;
    expect("Last updated [PR-B GO-LIVE DATE]").toMatch(placeholder);
    expect(render(page).container.textContent).not.toMatch(placeholder);
    expect(readFileSync(join(__dirname, "..", "legal", name, "page.tsx"), "utf8")).not.toMatch(placeholder);
  });
});
