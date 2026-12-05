<template>
  <section class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4">
    <div>
      <h2 class="text-base font-semibold text-moon m-0">{{ t('authUi.billing.topUpsTitle') }}</h2>
      <p class="text-xs text-moon/60 mt-1 mb-0">{{ t('authUi.billing.topUpsSubtitle') }}</p>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
      <article
        v-for="pack in summary.catalog.topUps"
        :key="pack.id"
        class="rounded-xl border border-white/10 bg-white/[0.02] p-4 flex flex-col gap-3"
      >
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-moon m-0">{{ pack.name }}</h3>
          <Tag
            v-if="pack.bonusPercent > 0"
            :value="t('authUi.billing.topUpBonus', { percent: pack.bonusPercent })"
            severity="success"
          />
        </div>
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-2xl font-semibold text-moon tabular-nums">
            {{ formatUsdFromCents(pack.priceCents) }}
          </span>
          <span class="text-sm font-medium text-emerald-300 tabular-nums">
            {{ formatCredits(pack.creditsMicro, locale) }} cr
          </span>
        </div>
        <div class="text-xs text-moon/60 flex-1">
          {{
            t('authUi.billing.topUpChapters', {
              chapters: estimateChaptersFromMicro(pack.creditsMicro),
            })
          }}
        </div>
        <Button
          :label="buttonLabel(pack)"
          size="small"
          outlined
          :disabled="isPackDisabled(pack)"
          :loading="busyAction === pack.id"
          class="w-full"
          @click="emit('buyTopUp', pack.id)"
        />
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import Tag from 'primevue/tag';
import {
  estimateChaptersFromMicro,
  formatCredits,
  formatUsdFromCents,
  type BillingSummaryDto,
  type BillingTopUpCatalogItem,
  type BillingTopUpPackId,
} from 'src/services/billing-service';
import type { BillingBusyAction } from 'src/composables/billing/useBillingPage';

const props = defineProps<{
  summary: BillingSummaryDto;
  busyAction: BillingBusyAction;
}>();

const emit = defineEmits<{ buyTopUp: [packId: BillingTopUpPackId] }>();

const { t, locale } = useI18n();

const isPackDisabled = (pack: BillingTopUpCatalogItem): boolean => {
  if (!props.summary.stripeConfigured || !pack.configured) return true;
  if (props.summary.balance.frozen) return true;
  return props.busyAction !== null && props.busyAction !== pack.id;
};

const buttonLabel = (pack: BillingTopUpCatalogItem): string =>
  !props.summary.stripeConfigured || !pack.configured
    ? t('authUi.billing.comingSoon')
    : t('authUi.billing.buyPack');
</script>
