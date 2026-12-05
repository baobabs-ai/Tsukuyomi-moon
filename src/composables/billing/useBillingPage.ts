import { computed, inject, onMounted, provide, ref, watch, type InjectionKey } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore, type AuthDialogMode } from 'src/stores/auth';
import { useCreditsStore } from 'src/stores/credits';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import {
  BillingService,
  type BillingPlanId,
  type BillingSummaryDto,
  type BillingTopUpPackId,
  type LedgerPage,
} from 'src/services/billing-service';

const BILLING_LEDGER_PAGE_SIZE = 20;

export type BillingBusyAction = BillingPlanId | BillingTopUpPackId | 'portal' | null;

/** Indirection so tests can verify Stripe checkout / portal redirects without navigating jsdom. */
export const billingRuntime = {
  redirect(url: string): void {
    window.location.assign(url);
  },
};

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below when Clipboard API is unavailable or blocked
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function createBillingPageState() {
  const { t } = useI18n();
  const route = useRoute();
  const router = useRouter();
  const authStore = useAuthStore();
  const creditsStore = useCreditsStore();
  const toast = useToastWithHistory();

  const loading = ref(true);
  const errorMessage = ref('');
  const summary = ref<BillingSummaryDto | null>(null);
  const ledger = ref<LedgerPage>({
    entries: [],
    total: 0,
    limit: BILLING_LEDGER_PAGE_SIZE,
    offset: 0,
  });
  const ledgerLoading = ref(false);
  const ledgerOffset = ref(0);
  const busyAction = ref<BillingBusyAction>(null);
  const copiedReferral = ref(false);

  const isAuthenticated = computed(() => authStore.isAuthenticated);
  const currentPlan = computed(() => summary.value?.plan ?? authStore.user?.plan ?? 'free');
  const hasPrevLedger = computed(() => ledgerOffset.value > 0);
  const hasMoreLedger = computed(
    () => ledgerOffset.value + ledger.value.entries.length < ledger.value.total,
  );

  const notifyError = (error: unknown) => {
    toast.add({
      severity: 'error',
      summary: error instanceof Error ? error.message : String(error),
      life: 4000,
    });
  };

  const loadBillingData = async (): Promise<void> => {
    if (!isAuthenticated.value) {
      summary.value = null;
      ledger.value = { entries: [], total: 0, limit: BILLING_LEDGER_PAGE_SIZE, offset: 0 };
      loading.value = false;
      return;
    }
    loading.value = true;
    errorMessage.value = '';
    try {
      const [sum, page] = await Promise.all([
        BillingService.getSummary(),
        BillingService.getLedger(BILLING_LEDGER_PAGE_SIZE, ledgerOffset.value),
      ]);
      summary.value = sum;
      ledger.value = page;
      creditsStore.applyWalletSnapshot(sum.balance);
    } catch (error) {
      errorMessage.value = t('authUi.billing.loadError', {
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      loading.value = false;
    }
  };

  const loadLedgerPage = async (): Promise<void> => {
    if (!isAuthenticated.value) return;
    ledgerLoading.value = true;
    try {
      ledger.value = await BillingService.getLedger(BILLING_LEDGER_PAGE_SIZE, ledgerOffset.value);
    } catch (error) {
      notifyError(error);
    } finally {
      ledgerLoading.value = false;
    }
  };

  const nextLedgerPage = async (): Promise<void> => {
    if (!hasMoreLedger.value) return;
    ledgerOffset.value += BILLING_LEDGER_PAGE_SIZE;
    await loadLedgerPage();
  };

  const prevLedgerPage = async (): Promise<void> => {
    if (!hasPrevLedger.value) return;
    ledgerOffset.value = Math.max(0, ledgerOffset.value - BILLING_LEDGER_PAGE_SIZE);
    await loadLedgerPage();
  };

  const runRedirectAction = async (
    action: Exclude<BillingBusyAction, null>,
    run: () => Promise<{ url: string }>,
  ): Promise<void> => {
    busyAction.value = action;
    try {
      const result = await run();
      billingRuntime.redirect(result.url);
    } catch (error) {
      notifyError(error);
    } finally {
      busyAction.value = null;
    }
  };

  const subscribe = (planId: BillingPlanId): Promise<void> =>
    runRedirectAction(planId, () => BillingService.createSubscriptionCheckout(planId));

  const buyTopUp = (packId: BillingTopUpPackId): Promise<void> =>
    runRedirectAction(packId, () => BillingService.createTopUpCheckout(packId));

  const openPortal = (): Promise<void> =>
    runRedirectAction('portal', () => BillingService.createPortalSession());

  const copyReferralLink = async (): Promise<void> => {
    const url = summary.value?.referrals.shareUrl;
    if (!url) return;
    const copied = await copyTextWithFallback(url);
    if (copied) {
      copiedReferral.value = true;
      toast.add({
        severity: 'success',
        summary: t('authUi.billing.referralCopied'),
        life: 3000,
      });
      setTimeout(() => {
        copiedReferral.value = false;
      }, 2000);
    } else {
      toast.add({
        severity: 'warn',
        summary: t('authUi.billing.referralCopyFailed'),
        life: 3000,
      });
    }
  };

  const openSignIn = (mode: AuthDialogMode): void => {
    authStore.openDialog(mode);
  };

  watch(
    () => [authStore.checked, authStore.isAuthenticated] as const,
    ([checked, authed]) => {
      if (!checked) return;
      if (!authed) {
        summary.value = null;
        ledger.value = { entries: [], total: 0, limit: BILLING_LEDGER_PAGE_SIZE, offset: 0 };
        loading.value = false;
        return;
      }
      ledgerOffset.value = 0;
      void loadBillingData();
    },
    { immediate: true },
  );

  onMounted(() => {
    const checkout = route.query.checkout;
    if (checkout !== 'success' && checkout !== 'cancelled') return;

    const kind = route.query.kind;
    if (checkout === 'success') {
      toast.add({
        severity: 'success',
        summary: t(
          kind === 'topup'
            ? 'authUi.billing.checkoutSuccessTopUp'
            : 'authUi.billing.checkoutSuccessSubscription',
        ),
        life: 5000,
      });
      if (isAuthenticated.value) {
        void authStore.initSession().then(() => loadBillingData());
      }
    } else {
      toast.add({
        severity: 'info',
        summary: t('authUi.billing.checkoutCancelled'),
        life: 4000,
      });
    }

    const nextQuery = { ...route.query };
    delete nextQuery.checkout;
    delete nextQuery.kind;
    void router.replace({ path: route.path, query: nextQuery });
  });

  return {
    loading,
    errorMessage,
    summary,
    ledger,
    ledgerLoading,
    ledgerOffset,
    ledgerLimit: BILLING_LEDGER_PAGE_SIZE,
    busyAction,
    copiedReferral,
    isAuthenticated,
    currentPlan,
    hasPrevLedger,
    hasMoreLedger,
    loadBillingData,
    nextLedgerPage,
    prevLedgerPage,
    subscribe,
    buyTopUp,
    openPortal,
    copyReferralLink,
    openSignIn,
  };
}

type BillingPageContext = ReturnType<typeof createBillingPageState>;
const BILLING_PAGE_KEY: InjectionKey<BillingPageContext> = Symbol('billing-page');

export function provideBillingPage(): BillingPageContext {
  const ctx = createBillingPageState();
  provide(BILLING_PAGE_KEY, ctx);
  return ctx;
}

export function injectBillingPage(): BillingPageContext {
  const ctx = inject(BILLING_PAGE_KEY);
  if (!ctx) {
    throw new Error('injectBillingPage() must be called inside BillingPage');
  }
  return ctx;
}
