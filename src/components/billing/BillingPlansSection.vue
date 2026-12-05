<template>
  <section class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h2 class="text-base font-semibold text-moon m-0">{{ t('authUi.billing.plansTitle') }}</h2>
        <p class="text-xs text-moon/60 mt-1 mb-0">{{ t('authUi.billing.plansSubtitle') }}</p>
      </div>
      <Button
        v-if="showPortalButton"
        :label="t('authUi.billing.managePlan')"
        icon="pi pi-external-link"
        size="small"
        outlined
        :loading="busyAction === 'portal'"
        @click="emit('openPortal')"
      />
    </div>

    <Message v-if="!summary.stripeConfigured" severity="info" :closable="false">
      {{ t('authUi.billing.notConfiguredNotice') }}
    </Message>

    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      <!-- Free / BYOK Plan -->
      <article class="rounded-xl border border-white/10 bg-white/[0.02] p-4 flex flex-col gap-3">
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-moon m-0">
            {{ t('authUi.billing.planFreeName') }}
          </h3>
          <Tag
            v-if="currentPlan === 'free'"
            :value="t('authUi.billing.currentPlan')"
            severity="success"
          />
        </div>
        <div class="text-2xl font-semibold text-moon tabular-nums">
          {{ t('authUi.billing.planFreePrice') }}
        </div>
        <ul class="m-0 pl-4 space-y-1.5 text-xs text-moon/70 flex-1">
          <li>{{ t('authUi.billing.planFreeCredits') }}</li>
          <li>{{ t('authUi.billing.planFreeStorage') }}</li>
          <li>{{ t('authUi.billing.planFreeFeature') }}</li>
        </ul>
      </article>

      <!-- Paid Plans (Reader / Pro) -->
      <article
        v-for="plan in summary.catalog.plans"
        :key="plan.id"
        class="rounded-xl border p-4 flex flex-col gap-3"
        :class="planCardClass(plan)"
      >
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-moon m-0">{{ plan.name }}</h3>
          <Tag
            v-if="isCurrentPlan(plan)"
            :value="t('authUi.billing.currentPlan')"
            severity="success"
          />
        </div>
        <div class="flex items-baseline gap-1">
          <span class="text-2xl font-semibold text-moon tabular-nums">
            {{ formatUsdFromCents(plan.priceCents) }}
          </span>
          <span class="text-xs text-moon/55">{{ t('authUi.billing.perMonth') }}</span>
        </div>
        <ul class="m-0 pl-4 space-y-1.5 text-xs text-moon/75 flex-1">
          <li>
            {{
              t('authUi.billing.planMonthlyCredits', {
                credits: formatCredits(plan.monthlyCreditsMicro, locale),
                chapters: estimateChaptersFromMicro(plan.monthlyCreditsMicro),
              })
            }}
          </li>
          <li>
            {{
              t('authUi.billing.planStorage', {
                quota: formatFileSize(plan.storageQuotaBytes, 0),
              })
            }}
          </li>
          <li>{{ t('authUi.billing.planAllModels') }}</li>
        </ul>
        <Button
          :label="actionLabel(plan)"
          size="small"
          :outlined="isCurrentPlan(plan)"
          :disabled="isActionDisabled(plan)"
          :loading="busyAction === plan.id"
          class="w-full"
          @click="handlePlanClick(plan)"
        />
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import Message from 'primevue/message';
import Tag from 'primevue/tag';
import {
  estimateChaptersFromMicro,
  formatCredits,
  formatUsdFromCents,
  type BillingPlanCatalogItem,
  type BillingPlanId,
  type BillingSummaryDto,
} from 'src/services/billing-service';
import type { BillingBusyAction } from 'src/composables/billing/useBillingPage';
import { formatFileSize } from 'src/utils/format';

const props = defineProps<{
  summary: BillingSummaryDto;
  currentPlan: string;
  busyAction: BillingBusyAction;
}>();

const emit = defineEmits<{
  subscribe: [planId: BillingPlanId];
  openPortal: [];
}>();

const { t, locale } = useI18n();

const hasActiveSubscription = computed(
  () =>
    props.summary.subscription !== null &&
    ['active', 'trialing', 'past_due'].includes(props.summary.subscription.status),
);

const showPortalButton = computed(
  () => props.summary.stripeConfigured && props.summary.hasCustomer,
);

const isCurrentPlan = (plan: BillingPlanCatalogItem): boolean => props.currentPlan === plan.id;

const planCardClass = (plan: BillingPlanCatalogItem): string =>
  plan.id === 'pro' ? 'border-primary/40 bg-primary/[0.06]' : 'border-white/15 bg-white/[0.03]';

const isActionDisabled = (plan: BillingPlanCatalogItem): boolean => {
  if (!props.summary.stripeConfigured || !plan.configured) return true;
  if (props.summary.balance.frozen) return true;
  return props.busyAction !== null && props.busyAction !== plan.id;
};

const actionLabel = (plan: BillingPlanCatalogItem): string => {
  if (!props.summary.stripeConfigured || !plan.configured) {
    return t('authUi.billing.comingSoon');
  }
  if (isCurrentPlan(plan) || hasActiveSubscription.value) {
    return t('authUi.billing.managePlan');
  }
  return t('authUi.billing.subscribe');
};

const handlePlanClick = (plan: BillingPlanCatalogItem) => {
  if (isCurrentPlan(plan) && showPortalButton.value) {
    emit('openPortal');
    return;
  }
  emit('subscribe', plan.id);
};
</script>
