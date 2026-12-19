/**
 * register() and the first touch: sent when this browser holds a live one,
 * the request body unchanged otherwise, deleted once the signup has succeeded,
 * kept when it failed, and never in the way of the signup.
 *
 * Runs the real AuthProvider and the real auth service; only the HTTP client
 * and navigation are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { AuthProvider, useAuth } from "@/lib/contexts/auth-context";
import { organizationsService } from "@/lib/services/organizations.service";
import { FIRST_TOUCH_STORAGE_KEY } from "@/lib/attribution/first-touch";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: push, refresh: () => {}, back: () => {}, prefetch: () => {} }),
  usePathname: () => "/register",
  useSearchParams: () => new URLSearchParams(),
}));

const EMAIL = "user@example.com";
const PASSWORD = "placeholder-password";
const NAME = "User One";
const SIGNUP = { email: EMAIL, password: PASSWORD, fullName: NAME };
const TOUCH = { source: "example-news", medium: "email", campaign: "launch-week", referrerHost: "news.example.com", landingPath: "/pricing" };
const SESSION = { accessToken: "access-placeholder", refreshToken: "refresh-placeholder", user: { id: "user-1", email: EMAIL, fullName: NAME } };

let auth: ReturnType<typeof useAuth>;
let post: ReturnType<typeof vi.spyOn>;

function Probe({ onAuth }: { onAuth: (value: ReturnType<typeof useAuth>) => void }) {
  onAuth(useAuth());
  return null;
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <Probe onAuth={(value) => (auth = value)} />
      </AuthProvider>
    </QueryClientProvider>
  );
  await act(async () => {});
}

const store = (at = Date.now()) => localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify({ v: 1, ...TOUCH, at }));
const signUp = () => act(() => auth.register(EMAIL, PASSWORD, NAME));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  push.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(organizationsService, "getAll").mockResolvedValue([] as never);
  post = vi.spyOn(api, "post").mockResolvedValue({ data: { success: true, data: SESSION } } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("register() and the first touch", () => {
  it("sends the live first touch, without its date or version, and deletes it after success", async () => {
    store();
    await mount();

    await signUp();

    expect(post).toHaveBeenCalledWith("/api/auth/register", { ...SIGNUP, attribution: TOUCH });
    expect(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBeNull();
    expect(push).toHaveBeenCalledWith("/dashboard");
  });

  it.each([
    ["none stored", () => {}],
    ["an expired one stored", () => store(Date.now() - 90 * 24 * 60 * 60 * 1000)],
  ])("%s: the request body is exactly what it was before attribution existed", async (_label, arrange) => {
    arrange();
    await mount();

    await signUp();

    const [url, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe("/api/auth/register");
    expect(Object.keys(body)).toEqual(["email", "password", "fullName"]);
    expect(body).toEqual(SIGNUP);
  });

  it("a failed signup keeps the record, and the retry sends it", async () => {
    store();
    await mount();
    const before = localStorage.getItem(FIRST_TOUCH_STORAGE_KEY);
    post.mockRejectedValueOnce(new Error("signup refused") as never);

    await act(async () => {
      await expect(auth.register(EMAIL, PASSWORD, NAME)).rejects.toThrow("signup refused");
    });
    expect(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBe(before);

    await signUp();
    expect(post).toHaveBeenLastCalledWith("/api/auth/register", { ...SIGNUP, attribution: TOUCH });
    expect(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBeNull();
  });

  it.each(["getItem", "removeItem"] as const)("storage %s failing for the first touch: the signup goes through", async (method) => {
    store();
    await mount();
    const real = Storage.prototype[method] as (this: Storage, key: string) => unknown;
    vi.spyOn(Storage.prototype, method).mockImplementation(function (this: Storage, key: string) {
      if (key === FIRST_TOUCH_STORAGE_KEY) throw new DOMException("blocked", "SecurityError");
      return real.call(this, key) as never;
    });

    await signUp();

    expect(post).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith("/dashboard");
  });

  it("writes no attribution value to the console, on success or failure", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    store();
    await mount();
    post.mockRejectedValueOnce(Object.assign(new Error("signup refused"), { config: { data: JSON.stringify({ attribution: TOUCH }) } }) as never);

    await act(async () => {
      await expect(auth.register(EMAIL, PASSWORD, NAME)).rejects.toThrow();
    });
    await signUp();

    expect(lines.join("\n")).toContain("Registration failed");
    for (const value of Object.values(TOUCH).filter((v) => v !== "email")) expect(lines.join("\n")).not.toContain(value);
  });
});
