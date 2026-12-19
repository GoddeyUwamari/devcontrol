/**
 * Where a first touch is captured: every page under the marketing layout, and
 * the register page (outside it). Nowhere else.
 */
import { StrictMode } from "react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { FIRST_TOUCH_STORAGE_KEY } from "@/lib/attribution/first-touch";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: () => {}, back: () => {}, prefetch: () => {} }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock("@/lib/contexts/auth-context", () => ({ useAuth: () => ({ login: vi.fn(), register: vi.fn() }) }));
vi.mock("@/components/layout/MarketingNav", () => ({ MarketingNav: () => null }));
vi.mock("@/components/footer", () => ({ Footer: () => null }));
vi.mock("@/components/analytics/site-analytics", () => ({ SiteAnalytics: () => null }));

// Radix Checkbox measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

import MarketingLayout from "@/app/(marketing)/layout";
import RegisterPage from "@/app/(auth)/register/page";
import LoginPage from "@/app/(auth)/login/page";
import { FirstTouchCapture } from "../first-touch-capture";

const TAGS = "utm_source=example-news&utm_medium=email&utm_campaign=launch-week";
const stored = () => JSON.parse(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY) ?? "null");

beforeEach(() => localStorage.clear());

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("capture points", () => {
  it("a page under the marketing layout records the link", () => {
    window.history.replaceState(null, "", `/pricing?${TAGS}`);
    render(<MarketingLayout><p>page</p></MarketingLayout>);
    expect(stored()).toMatchObject({ source: "example-news", medium: "email", campaign: "launch-week", landingPath: "/pricing" });
  });

  it("the component itself renders no markup", () => {
    const { container } = render(<FirstTouchCapture />);
    expect(container.innerHTML).toBe("");
  });

  it("the register page records the link, still takes ?from=, and Strict Mode's second run changes nothing", () => {
    window.history.replaceState(null, "", `/register?from=%2Faccept-invitation&${TAGS}`);
    render(<StrictMode><RegisterPage /></StrictMode>);
    expect(stored()).toMatchObject({ campaign: "launch-week", landingPath: "/register" });
    expect(window.location.search).toBe(`?${TAGS}`);
  });

  it("form fields left in the register URL are never recorded", () => {
    window.history.replaceState(null, "", `/register?email=jane%40example.com&password=PLACEHOLDER-pw-1&${TAGS}`);
    render(<RegisterPage />);
    const raw = localStorage.getItem(FIRST_TOUCH_STORAGE_KEY) as string;
    expect(raw).not.toContain("jane");
    expect(raw).not.toContain("PLACEHOLDER");
  });

  it("the login page records nothing", () => {
    window.history.replaceState(null, "", `/login?${TAGS}`);
    render(<LoginPage />);
    expect(stored()).toBeNull();
  });

  it("no other file calls the capture", () => {
    const root = join(__dirname, "..", "..", "..");
    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        if (name === "node_modules" || name === "__tests__") return [];
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return sources(path);
        return /\.tsx?$/.test(name) ? [path] : [];
      });
    const users = ["app", "components", "lib", "hooks"]
      .flatMap((dir) => sources(join(root, dir)))
      .filter((path) => /captureFirstTouch|FirstTouchCapture/.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path));
    expect(users.sort()).toEqual([
      "app/(auth)/register/page.tsx",
      "app/(marketing)/layout.tsx",
      "components/analytics/first-touch-capture.tsx",
      "lib/attribution/first-touch.ts",
    ]);
  });
});
