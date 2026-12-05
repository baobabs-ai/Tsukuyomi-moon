import type { WalletSnapshot } from 'src/services/billing-service';

export type ManagedAiBillingErrorCode = 'AI_INSUFFICIENT_CREDITS' | 'AI_ACCOUNT_FROZEN';

export interface ManagedAiBillingErrorPayload {
  code: ManagedAiBillingErrorCode;
  message: string;
  model?: string;
  starterEligible?: boolean;
  requiredMicro?: number;
  balance?: WalletSnapshot;
}

type SettledListener = () => void;
type BillingErrorListener = (payload: ManagedAiBillingErrorPayload) => void;

const settledListeners = new Set<SettledListener>();
const billingErrorListeners = new Set<BillingErrorListener>();

export function emitManagedAiSettled(): void {
  for (const listener of settledListeners) {
    try {
      listener();
    } catch (error) {
      console.error('[managed-ai-events] settled listener failed:', error);
    }
  }
}

export function onManagedAiSettled(listener: SettledListener): () => void {
  settledListeners.add(listener);
  return () => {
    settledListeners.delete(listener);
  };
}

export function emitManagedAiBillingError(payload: ManagedAiBillingErrorPayload): void {
  for (const listener of billingErrorListeners) {
    try {
      listener(payload);
    } catch (error) {
      console.error('[managed-ai-events] billing error listener failed:', error);
    }
  }
}

export function onManagedAiBillingError(listener: BillingErrorListener): () => void {
  billingErrorListeners.add(listener);
  return () => {
    billingErrorListeners.delete(listener);
  };
}
