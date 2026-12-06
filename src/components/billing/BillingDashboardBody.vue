<template>
  <div
    v-if="!ctx.isAuthenticated.value"
    class="rounded-xl border border-white/10 bg-white/[0.03] p-6 text-center space-y-3"
  >
    <i class="pi pi-wallet text-3xl text-emerald-300" aria-hidden="true" />
    <h2 class="text-lg font-semibold text-moon m-0">{{ t('authUi.billing.signedOutTitle') }}</h2>
    <p class="text-xs text-moon/65 max-w-md mx-auto m-0">
      {{ t('authUi.billing.signedOutDescription') }}
    </p>
    <div class="flex flex-wrap items-center justify-center gap-2 pt-2">
      <Button
        :label="t('authUi.billing.registerCta')"
        icon="pi pi-user-plus"
        size="small"
        @click="ctx.openSignIn('register')"
      />
      <Button
        :label="t('authUi.billing.signInCta')"
        icon="pi pi-sign-in"
        size="small"
        severity="secondary"
        outlined
        @click="ctx.openSignIn('login')"
      />
    </div>
  </div>

  <template v-else>
    <Message v-if="ctx.errorMessage.value" severity="error" :closable="false">
      {{ ctx.errorMessage.value }}
    </Message>

    <div
      v-if="ctx.loading.value && !ctx.summary.value"
      class="text-sm text-moon/70 py-12 text-center"
    >
      {{ t('authUi.billing.loading') }}
    </div>

    <template v-else-if="ctx.summary.value">
      <BillingBalanceCards
        :summary="ctx.summary.value"
        :busy-action="ctx.busyAction.value"
        :compact="compact"
        @open-portal="ctx.openPortal"
      />
    </template>
  </template>

  <ManagedModelCatalog />
  <template v-if="ctx.isAuthenticated.value && ctx.summary.value">
    <BillingPlansSection
      :summary="ctx.summary.value"
      :current-plan="ctx.currentPlan.value"
      :busy-action="ctx.busyAction.value"
      @subscribe="ctx.subscribe"
      @open-portal="ctx.openPortal"
    />

      <BillingTopUpSection
        :summary="ctx.summary.value"
        :busy-action="ctx.busyAction.value"
        @buy-top-up="ctx.buyTopUp"
      />

      <BillingReferralsSection
        :referrals="ctx.summary.value.referrals"
        :copied="ctx.copiedReferral.value"
        @copy="ctx.copyReferralLink"
      />

    <BillingLedgerSection
      :ledger="ctx.ledger.value"
      :offset="ctx.ledgerOffset.value"
      :limit="ctx.ledgerLimit"
      :has-prev="ctx.hasPrevLedger.value"
      :has-more="ctx.hasMoreLedger.value"
      :loading="ctx.ledgerLoading.value"
      @prev-page="ctx.prevLedgerPage"
      @next-page="ctx.nextLedgerPage"
    />
  </template>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import Message from 'primevue/message';
import { injectBillingPage } from 'src/composables/billing/useBillingPage';
import ManagedModelCatalog from 'src/components/ai/ManagedModelCatalog.vue';
import BillingBalanceCards from './BillingBalanceCards.vue';
import BillingPlansSection from './BillingPlansSection.vue';
import BillingTopUpSection from './BillingTopUpSection.vue';
import BillingReferralsSection from './BillingReferralsSection.vue';
import BillingLedgerSection from './BillingLedgerSection.vue';

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false });

const { t } = useI18n();
const ctx = injectBillingPage();
</script>
