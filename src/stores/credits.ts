import { acceptHMRUpdate, defineStore } from 'pinia';
import {
  BillingService,
  estimateChaptersFromMicro,
  microToCredits,
  type WalletSnapshot,
} from 'src/services/billing-service';
import type {
  ManagedAiBillingErrorCode,
  ManagedAiBillingErrorPayload,
} from 'src/services/managed-ai-events';

export interface InsufficientCreditsContext {
  code: ManagedAiBillingErrorCode;
  message: string;
  model?: string;
  starterEligible?: boolean;
  requiredMicro?: number;
}

export const useCreditsStore = defineStore('credits', {
  state: () => ({
    wallet: null as WalletSnapshot | null,
    loading: false,
    loaded: false,
    insufficientCreditsDialogVisible: false,
    insufficientCreditsContext: null as InsufficientCreditsContext | null,
  }),

  getters: {
    totalAvailableMicro: (state): number => state.wallet?.availableForStarterModelsMicro ?? 0,
    totalAvailableCredits(): number {
      return microToCredits(this.totalAvailableMicro);
    },
    monthlyCredits: (state): number => microToCredits(state.wallet?.subBalanceMicro ?? 0),
    topupCredits: (state): number => microToCredits(state.wallet?.topupBalanceMicro ?? 0),
    starterCredits: (state): number => microToCredits(state.wallet?.starterBalanceMicro ?? 0),
    estimatedChaptersRemaining(): number {
      return estimateChaptersFromMicro(this.totalAvailableMicro);
    },
    isFrozen: (state): boolean => Boolean(state.wallet?.frozen),
    hasStarterOnlyCredits(): boolean {
      const wallet = this.wallet;
      return (
        !!wallet &&
        wallet.starterBalanceMicro > 0 &&
        wallet.subBalanceMicro + wallet.topupBalanceMicro === 0
      );
    },
  },

  actions: {
    async refreshBalance(): Promise<WalletSnapshot | null> {
      this.loading = true;
      try {
        const snapshot = await BillingService.getBalance();
        if (snapshot) {
          this.wallet = snapshot;
        }
        this.loaded = true;
        return snapshot;
      } finally {
        this.loading = false;
      }
    },

    applyWalletSnapshot(snapshot: WalletSnapshot): void {
      this.wallet = snapshot;
      this.loaded = true;
    },

    openInsufficientCreditsDialog(context?: InsufficientCreditsContext): void {
      this.insufficientCreditsContext = context ?? {
        code: 'AI_INSUFFICIENT_CREDITS',
        message: '',
      };
      this.insufficientCreditsDialogVisible = true;
    },

    closeInsufficientCreditsDialog(): void {
      this.insufficientCreditsDialogVisible = false;
    },

    handleBillingError(detail: ManagedAiBillingErrorPayload): void {
      if (detail.balance) {
        this.applyWalletSnapshot(detail.balance);
      }
      this.openInsufficientCreditsDialog({
        code: detail.code,
        message: detail.message,
        ...(detail.model !== undefined ? { model: detail.model } : {}),
        ...(detail.starterEligible !== undefined
          ? { starterEligible: detail.starterEligible }
          : {}),
        ...(detail.requiredMicro !== undefined ? { requiredMicro: detail.requiredMicro } : {}),
      });
      void this.refreshBalance();
    },

    reset(): void {
      this.wallet = null;
      this.loading = false;
      this.loaded = false;
      this.insufficientCreditsDialogVisible = false;
      this.insufficientCreditsContext = null;
    },
  },
});

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useCreditsStore, import.meta.hot));
}
