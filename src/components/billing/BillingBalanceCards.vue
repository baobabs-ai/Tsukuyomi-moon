<template>
  <div class="space-y-3">
    <Message v-if="summary.balance.frozen" severity="error" :closable="false">
      {{ t('authUi.billing.frozenBanner') }}
    </Message>

    <Message v-else-if="isPastDue" severity="warn" :closable="false">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span>{{ t('authUi.billing.pastDueBanner') }}</span>
        <Button
          v-if="summary.hasCustomer && summary.stripeConfigured"
          :label="t('authUi.billing.manageBilling')"
          size="small"
          outlined
          :loading="busyAction === 'portal'"
          @click="emit('openPortal')"
        />
      </div>
    </Message>

    <div :class="gridClass">
      <div class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1">
        <div class="text-xs text-moon/60">{{ t('authUi.billing.balanceMonthly') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">{{ monthlyFormatted }}</div>
        <div class="text-xs text-moon/55">{{ monthlySubtitle }}</div>
      </div>

      <div class="rounded-xl border border-emerald-400/25 bg-emerald-400/[0.05] p-4 space-y-1">
        <div class="text-xs text-emerald-200/80">{{ t('authUi.billing.balanceTopUp') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">{{ topUpFormatted }}</div>
        <div class="text-xs text-emerald-200/70">{{ t('authUi.billing.balanceTopUpHint') }}</div>
      </div>

      <div
        v-if="summary.balance.starterBalanceMicro > 0"
        class="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-1"
      >
        <div class="text-xs text-moon/60">{{ t('authUi.billing.balanceStarter') }}</div>
        <div class="text-2xl font-semibold text-moon tabular-nums">{{ starterFormatted }}</div>
        <div class="text-xs text-moon/55">{{ t('authUi.billing.balanceStarterHint') }}</div>
      </div>
    </div>

    <div class="text-xs text-moon/60">
      <i class="pi pi-bolt mr-1 text-emerald-300" aria-hidden="true" />
      {{ t('authUi.billing.balanceChapters', { chapters: estimatedChapters }) }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import Message from 'primevue/message';
import {
  estimateChaptersFromMicro,
  formatCredits,
  type BillingSummaryDto,
} from 'src/services/billing-service';
import type { BillingBusyAction } from 'src/composables/billing/useBillingPage';

const props = withDefaults(
  defineProps<{
    summary: BillingSummaryDto;
    busyAction: BillingBusyAction;
    compact?: boolean;
  }>(),
  { compact: false },
);

const emit = defineEmits<{ openPortal: [] }>();

const { t, locale } = useI18n();

const isPastDue = computed(() => props.summary.subscription?.status === 'past_due');
const monthlyFormatted = computed(() =>
  formatCredits(props.summary.balance.subBalanceMicro, locale.value),
);
const topUpFormatted = computed(() =>
  formatCredits(props.summary.balance.topupBalanceMicro, locale.value),
);
const starterFormatted = computed(() =>
  formatCredits(props.summary.balance.starterBalanceMicro, locale.value),
);
const estimatedChapters = computed(() =>
  estimateChaptersFromMicro(props.summary.balance.availableForStarterModelsMicro),
);

const monthlySubtitle = computed(() => {
  const sub = props.summary.subscription;
  const hasActiveSub = sub !== null && ['active', 'trialing', 'past_due'].includes(sub.status);
  if (hasActiveSub && sub.currentPeriodEnd > 0) {
    const date = new Date(sub.currentPeriodEnd).toLocaleDateString(locale.value);
    return sub.cancelAtPeriodEnd
      ? t('authUi.billing.cancelAtPeriodEndNotice', { date })
      : t('authUi.billing.balanceMonthlyReset', { date });
  }
  if (props.summary.balance.subExpiresAt > 0 && props.summary.balance.subBalanceMicro > 0) {
    return t('authUi.billing.balanceMonthlyReset', {
      date: new Date(props.summary.balance.subExpiresAt).toLocaleDateString(locale.value),
    });
  }
  return t('authUi.billing.balanceMonthlyNone');
});

const gridClass = computed(() => {
  const hasStarter = props.summary.balance.starterBalanceMicro > 0;
  if (props.compact) return 'grid grid-cols-1 gap-3';
  return hasStarter
    ? 'grid grid-cols-1 md:grid-cols-3 gap-3'
    : 'grid grid-cols-1 md:grid-cols-2 gap-3';
});
</script>
