import { parseJsonResponseSafe } from 'src/utils/http-json';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  createdAt: number;
  isAdmin?: boolean;
}

export interface AuthProviders {
  google: boolean;
  turnstileSiteKey?: string | null;
}

export interface AuthSessionResponse {
  available: boolean;
  authenticated: boolean;
  user: AuthUser | null;
  providers: AuthProviders;
}

export interface AuthMutationResult {
  ok: boolean;
  user?: AuthUser;
  providers?: AuthProviders;
  trialGranted?: boolean;
  error?: string;
  code?: string;
}

interface RawAuthError {
  error?: string;
  code?: string;
}

function normalizeProviders(raw?: AuthProviders): AuthProviders {
  return {
    google: Boolean(raw?.google),
    turnstileSiteKey: typeof raw?.turnstileSiteKey === 'string' ? raw.turnstileSiteKey : null,
  };
}

export class AuthService {
  static async getSession(): Promise<AuthSessionResponse> {
    try {
      const response = await fetch('/api/auth/me', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (response.status === 404) {
        return {
          available: false,
          authenticated: false,
          user: null,
          providers: { google: false, turnstileSiteKey: null },
        };
      }
      const data = await parseJsonResponseSafe<{
        authenticated?: boolean;
        user?: AuthUser | null;
        providers?: AuthProviders;
      }>(response);
      if (!response.ok || !data || typeof data.authenticated !== 'boolean') {
        return {
          available: false,
          authenticated: false,
          user: null,
          providers: { google: false, turnstileSiteKey: null },
        };
      }
      return {
        available: true,
        authenticated: data.authenticated,
        user: data.user ?? null,
        providers: normalizeProviders(data.providers),
      };
    } catch {
      return {
        available: false,
        authenticated: false,
        user: null,
        providers: { google: false, turnstileSiteKey: null },
      };
    }
  }

  static async register(input: {
    email: string;
    password: string;
    displayName?: string;
    turnstileToken?: string;
    referralCode?: string;
  }): Promise<AuthMutationResult> {
    return this.postAuth('/api/auth/register', input);
  }

  static async login(input: { email: string; password: string }): Promise<AuthMutationResult> {
    return this.postAuth('/api/auth/login', input);
  }

  static async logout(): Promise<boolean> {
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  static getGoogleAuthUrl(referralCode?: string | null): string {
    const trimmed = referralCode?.trim();
    if (trimmed) {
      return `/api/auth/google?ref=${encodeURIComponent(trimmed)}`;
    }
    return '/api/auth/google';
  }

  private static async postAuth(
    endpoint: string,
    payload: Record<string, unknown>,
  ): Promise<AuthMutationResult> {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = await parseJsonResponseSafe<
        { user?: AuthUser; providers?: AuthProviders; trialGranted?: boolean } & RawAuthError
      >(response);
      if (!response.ok || !data?.user) {
        return {
          ok: false,
          ...(data?.error ? { error: data.error } : {}),
          ...(data?.code ? { code: data.code } : {}),
        };
      }
      return {
        ok: true,
        user: data.user,
        ...(data.providers ? { providers: normalizeProviders(data.providers) } : {}),
        ...(typeof data.trialGranted === 'boolean' ? { trialGranted: data.trialGranted } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Network error',
        code: 'NETWORK_ERROR',
      };
    }
  }
}
