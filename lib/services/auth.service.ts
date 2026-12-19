import { api } from "../api";
import type { FirstTouch } from "../attribution/first-touch";
import type { User } from "../types";
import type { Organization } from "./organizations.service";

/**
 * Authentication API Response Types
 */
export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  email: string;
  password: string;
  fullName: string;
  /** Sent only when this browser holds a live first touch (lib/attribution/first-touch.ts). */
  attribution?: FirstTouch;
}

export interface AuthResponse {
  success: boolean;
  data: {
    user: User;
    accessToken: string;
    refreshToken: string;
    organization?: Organization;
  };
  message?: string;
}

export interface RefreshTokenResponse {
  success: boolean;
  data: {
    accessToken: string;
    refreshToken: string;
  };
}

export interface ForgotPasswordRequest {
  email: string;
}

export interface ResetPasswordRequest {
  token: string;
  password: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/**
 * Authentication Service
 * Handles all authentication-related API calls
 */
export const authService = {
  /**
   * Register a new user account
   */
  async register(data: RegisterRequest): Promise<AuthResponse> {
    const response = await api.post<AuthResponse>("/api/auth/register", data);
    return response.data;
  },

  /**
   * Login with email and password
   */
  async login(data: LoginRequest): Promise<AuthResponse> {
    const response = await api.post<AuthResponse>("/api/auth/login", data);
    return response.data;
  },

  /**
   * Logout current user
   */
  async logout(): Promise<void> {
    await api.post("/api/auth/logout");
  },

  /**
   * Get current authenticated user
   */
  async getCurrentUser(): Promise<User> {
    const response = await api.get<{ success: boolean; data: User }>(
      "/api/auth/me"
    );
    return response.data.data;
  },

  /**
   * Refresh access token using refresh token
   */
  async refreshToken(refreshToken: string): Promise<RefreshTokenResponse> {
    const response = await api.post<RefreshTokenResponse>(
      "/api/auth/refresh",
      {
        refreshToken,
      }
    );
    return response.data;
  },

  /**
   * Send password reset email
   */
  async forgotPassword(data: ForgotPasswordRequest): Promise<void> {
    await api.post("/api/auth/forgot-password", data);
  },

  /**
   * Reset password with token
   */
  async resetPassword(data: ResetPasswordRequest): Promise<void> {
    // The API takes the new password as `newPassword`.
    await api.post("/api/auth/reset-password", {
      token: data.token,
      newPassword: data.password,
    });
  },

  /**
   * Change password for authenticated user
   */
  async changePassword(data: ChangePasswordRequest): Promise<void> {
    await api.patch("/api/auth/change-password", data);
  },

  /**
   * Verify email with token
   */
  async verifyEmail(token: string): Promise<void> {
    await api.post("/api/auth/verify-email", { token });
  },
};

/**
 * Attributes shared by setting and clearing the auth cookie. Secure only over
 * https, so local http development can still set it.
 */
function authCookieAttributes(): string {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  return `; path=/; SameSite=Strict${secure}`;
}

/** The JWT payload of an access token, decoded without verification; null if unreadable. */
function decodeAccessTokenPayload(token: string | null): Record<string, unknown> | null {
  if (!token) return null;
  try {
    const payloadSegment = token.split('.')[1];
    if (!payloadSegment) return null;
    const normalized = payloadSegment.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(normalized));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

/**
 * Token Management Utilities
 */
export const tokenManager = {
  getAccessToken(): string | null {
    if (typeof window === "undefined") return null;
    return localStorage.getItem("accessToken");
  },

  setAccessToken(token: string): void {
    if (typeof window === "undefined") return;
    localStorage.setItem("accessToken", token);
  },

  getRefreshToken(): string | null {
    if (typeof window === "undefined") return null;
    return localStorage.getItem("refreshToken");
  },

  setRefreshToken(token: string): void {
    if (typeof window === "undefined") return;
    localStorage.setItem("refreshToken", token);
  },

  getSessionId(): string | null {
    if (typeof window === "undefined") return null;
    return localStorage.getItem("sessionId");
  },

  setSessionId(sessionId: string): void {
    if (typeof window === "undefined") return;
    localStorage.setItem("sessionId", sessionId);
  },

  getUser(): User | null {
    if (typeof window === "undefined") return null;
    const userStr = localStorage.getItem("user");
    if (!userStr || userStr === "undefined" || userStr === "null") return null;
    try {
      return JSON.parse(userStr);
    } catch {
      localStorage.removeItem("user");
      return null;
    }
  },

  setUser(user: User): void {
    if (typeof window === "undefined") return;
    localStorage.setItem("user", JSON.stringify(user));
  },

  clearAll(): void {
    if (typeof window === "undefined") return;
    localStorage.removeItem("accessToken");
    localStorage.removeItem("refreshToken");
    localStorage.removeItem("sessionId");
    localStorage.removeItem("user");
  },

  hasValidToken(): boolean {
    return !!this.getAccessToken();
  },

  /**
   * Read the `role` claim directly off the stored access token's JWT
   * payload (decoded, not verified -- this is UI-display-only; the
   * authoritative check is always the backend's own JWT verification, e.g.
   * StripeController.requireBillingAdmin). Needed because neither the
   * login/register response's `user` object nor AuthContext's
   * Organization type currently carries the caller's org role anywhere
   * (it's only ever returned as a sibling `organization.role` field at
   * login time and not persisted) -- see components/payments/
   * issue-refund-dialog.tsx's caller for why this exists.
   */
  getCurrentRole(): string | null {
    const payload = decodeAccessTokenPayload(this.getAccessToken());
    return typeof payload?.role === 'string' ? payload.role : null;
  },

  /**
   * The organization the stored access token is scoped to -- the
   * organization every API response in this session belongs to. Decoded,
   * not verified, like getCurrentRole(): used only to key cached copies of
   * that organization's data (lib/hooks/use-dependencies.ts), never to
   * authorize.
   */
  getCurrentOrganizationId(): string | null {
    const payload = decodeAccessTokenPayload(this.getAccessToken());
    return typeof payload?.organizationId === 'string' && payload.organizationId
      ? payload.organizationId
      : null;
  },

  /**
   * Set auth cookie for middleware
   */
  setAuthCookie(token: string): void {
    if (typeof window === "undefined") return;
    document.cookie = `auth-token=${token}; max-age=${30 * 24 * 60 * 60}${authCookieAttributes()}`;
  },

  /**
   * Clear auth cookie
   */
  clearAuthCookie(): void {
    if (typeof window === "undefined") return;
    document.cookie = `auth-token=; max-age=0${authCookieAttributes()}`;
  },
};
