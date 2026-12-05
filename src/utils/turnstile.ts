const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: 'light' | 'dark' | 'auto';
      callback?: (token: string) => void;
      'expired-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

type TurnstileWindow = Window & { turnstile?: TurnstileApi };

let scriptPromise: Promise<TurnstileApi | null> | null = null;

function getTurnstileApi(): TurnstileApi | null {
  if (typeof window === 'undefined') return null;
  return (window as TurnstileWindow).turnstile ?? null;
}

function loadTurnstileScript(): Promise<TurnstileApi | null> {
  const existing = getTurnstileApi();
  if (existing) return Promise.resolve(existing);
  if (typeof document === 'undefined') return Promise.resolve(null);
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise<TurnstileApi | null>((resolve) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(getTurnstileApi());
    script.onerror = () => {
      scriptPromise = null;
      resolve(null);
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export interface TurnstileCallbacks {
  onSuccess: (token: string) => void;
  onExpired?: () => void;
  onError?: () => void;
}

export async function renderTurnstileWidget(
  container: HTMLElement,
  siteKey: string,
  callbacks: TurnstileCallbacks,
): Promise<string | null> {
  const api = await loadTurnstileScript();
  if (!api) return null;
  return api.render(container, {
    sitekey: siteKey,
    theme: 'dark',
    callback: callbacks.onSuccess,
    ...(callbacks.onExpired ? { 'expired-callback': callbacks.onExpired } : {}),
    ...(callbacks.onError ? { 'error-callback': callbacks.onError } : {}),
  });
}

export function resetTurnstileWidget(widgetId: string | null): void {
  if (!widgetId) return;
  try {
    getTurnstileApi()?.reset(widgetId);
  } catch {
    // ignore widget teardown races
  }
}

export function removeTurnstileWidget(widgetId: string | null): void {
  if (!widgetId) return;
  try {
    getTurnstileApi()?.remove(widgetId);
  } catch {
    // ignore widget teardown races
  }
}
