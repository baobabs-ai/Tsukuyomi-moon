export const REFERRAL_STORAGE_KEY = 'saltedfish_ref_code';
const REFERRAL_CODE_RE = /^[A-Za-z0-9_-]{3,32}$/;

function sanitizeReferralCode(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || !REFERRAL_CODE_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Reads `?ref=<CODE>` from the landing URL search string and persists it in `sessionStorage`
 * so referral attribution survives SPA navigation before the visitor signs up.
 */
export function captureReferralCodeFromUrl(search?: string): string | null {
  try {
    const rawSearch = search ?? (typeof window !== 'undefined' ? window.location.search : '');
    if (!rawSearch) return getStoredReferralCode();
    const params = new URLSearchParams(rawSearch);
    const code = sanitizeReferralCode(params.get('ref'));
    if (!code) return null;
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(REFERRAL_STORAGE_KEY, code);
    }
    return code;
  } catch {
    return null;
  }
}

export function getStoredReferralCode(): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    return sanitizeReferralCode(sessionStorage.getItem(REFERRAL_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function clearStoredReferralCode(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(REFERRAL_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors in restricted environments
  }
}
