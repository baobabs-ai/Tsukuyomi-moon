<template>
  <section
    class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4"
    aria-labelledby="admin-money-title"
  >
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 id="admin-money-title" class="text-base font-semibold text-moon m-0">
          {{ t('authUi.admin.money.title') }}
        </h2>
        <p class="text-xs text-moon/65 mt-1 mb-0">{{ t('authUi.admin.money.period') }}</p>
      </div>
      <Button
        size="small"
        outlined
        icon="pi pi-refresh"
        :label="t('authUi.admin.refresh')"
        :loading="loading"
        :disabled="saving"
        @click="load(true)"
      />
    </div>
    <p v-if="error" role="alert" class="text-sm text-red-300">{{ error }}</p>
    <p v-if="loading && !report" role="status" class="text-sm text-moon/65">
      {{ t('authUi.admin.loading') }}
    </p>
    <template v-if="report && result">
      <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div
          v-for="metric in metrics"
          :key="metric.label"
          class="rounded-lg border border-white/10 p-3"
        >
          <div class="text-xs text-moon/65">{{ metric.label }}</div>
          <strong class="block text-xl text-moon tabular-nums">{{ metric.value }}</strong>
          <div v-if="metric.detail" class="text-xs text-moon/65">{{ metric.detail }}</div>
        </div>
      </div>
      <p v-if="!report.costs.revision" class="text-xs text-moon/65">
        {{ t('authUi.admin.money.noCosts') }}
      </p>
      <p v-if="report.sales.pendingFees" class="text-xs text-amber-300">
        {{ t('authUi.admin.money.pendingFees', { n: report.sales.pendingFees }) }}
      </p>
      <p
        v-if="report.wallet.unpricedRequests || report.sales.otherCurrencyPayments"
        class="text-xs text-amber-300"
      >
        {{
          t('authUi.admin.money.incomplete', {
            requests: report.wallet.unpricedRequests,
            payments: report.sales.otherCurrencyPayments,
          })
        }}
      </p>
      <dl class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 m-0">
        <div
          v-for="row in breakdown"
          :key="row.label"
          class="flex justify-between gap-2 border-b border-white/10 pb-1"
        >
          <dt class="text-moon/70">{{ row.label }}</dt>
          <dd class="m-0 text-moon tabular-nums">{{ dollars(row.value) }}</dd>
        </div>
      </dl>
      <p class="text-xs text-moon/65">
        {{
          t('authUi.admin.money.balances', {
            starter: credits(report.wallet.starterMicro),
            subscription: credits(report.wallet.subscriptionMicro),
            topup: credits(report.wallet.topupMicro),
          })
        }}
      </p>
      <details class="text-sm">
        <summary class="cursor-pointer text-moon">
          {{ t('authUi.admin.money.recordCosts') }}
        </summary>
        <form :key="report.costs.revision" class="space-y-3 mt-3" @submit.prevent="save">
          <p class="text-xs text-moon/65">{{ t('authUi.admin.money.costHelp') }}</p>
          <div class="grid gap-3 sm:grid-cols-2">
            <label
              v-for="field in fields"
              :key="field.key"
              class="flex flex-col gap-1 text-xs text-moon/75"
            >
              {{ field.label }}
              <input
                :name="field.key"
                type="number"
                step="0.01"
                min="0"
                max="10000000000"
                required
                :value="(report.costs[field.key] / 100).toFixed(2)"
                class="rounded border border-white/20 bg-night px-3 py-2 text-sm text-moon tabular-nums"
              />
            </label>
          </div>
          <Button
            type="submit"
            size="small"
            :label="t('authUi.admin.money.save')"
            :disabled="loading"
            :loading="saving"
          />
          <span v-if="saved" role="status" class="ml-2 text-xs text-moon/70">{{
            t('authUi.admin.money.saved')
          }}</span>
        </form>
      </details>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import { AdminService } from 'src/services/admin-service';
import { moneyResult, type MoneyCosts } from '../../../shared/admin-money';

const { t, locale } = useI18n();
const report = ref<Awaited<ReturnType<typeof AdminService.getMoney>> | null>(null);
const result = computed(() => report.value && moneyResult(report.value, report.value.wallet));
const error = ref('');
const loading = ref(false);
const saving = ref(false);
const saved = ref(false);
const controller = new AbortController();
const dollars = (n: number) =>
  n.toLocaleString(locale.value, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: n !== 0 && Math.abs(n) < 0.1 ? 6 : 2,
  });
const credits = (micro: number) =>
  (micro / 1000).toLocaleString(locale.value, { maximumFractionDigits: 3 });
const fields = computed(
  () =>
    [
      { key: 'stripeOtherCents', label: t('authUi.admin.money.stripeOther') },
      { key: 'fundingCents', label: t('authUi.admin.money.funding') },
      { key: 'operatingCents', label: t('authUi.admin.money.operating') },
      { key: 'taxCents', label: t('authUi.admin.money.tax') },
    ] as const,
);
const metrics = computed(() => {
  if (!report.value || !result.value) return [];
  const { starterMicro, subscriptionMicro, topupMicro } = report.value.wallet;
  const { salesAfterRefunds, profit, margin } = result.value;
  return [
    { label: t('authUi.admin.money.netSales'), value: dollars(salesAfterRefunds), detail: '' },
    { label: t('authUi.admin.money.fees'), value: dollars(result.value.fees), detail: '' },
    {
      label: t('authUi.admin.money.profit'),
      value: profit === null ? '—' : dollars(profit),
      detail:
        profit === null
          ? t('authUi.admin.money.subtotal', { value: dollars(result.value.recordedSubtotal) })
          : margin === null
            ? ''
            : t('authUi.admin.money.margin', {
                value: margin.toLocaleString(locale.value, {
                  style: 'percent',
                  maximumFractionDigits: 1,
                }),
              }),
    },
    {
      label: t('authUi.admin.money.credits'),
      value: credits(starterMicro + subscriptionMicro + topupMicro),
      detail: '',
    },
  ];
});
const breakdown = computed(() => {
  if (!report.value || !result.value) return [];
  const { sales, costs } = report.value;
  return [
    { label: t('authUi.admin.money.gross'), value: sales.grossCents / 100 },
    { label: t('authUi.admin.money.refunds'), value: sales.refundCents / 100 },
    { label: t('authUi.admin.money.disputed'), value: sales.disputedCents / 100 },
    { label: t('authUi.admin.money.processing'), value: sales.processingFeeCents / 100 },
    { label: t('authUi.admin.money.ai'), value: result.value.ai },
    ...fields.value.map((f) => ({ label: f.label, value: costs[f.key] / 100 })),
  ];
});

async function load(reconcile = false) {
  if (loading.value) return;
  error.value = '';
  loading.value = true;
  try {
    report.value = await AdminService.getMoney(controller.signal, reconcile);
  } catch {
    if (!controller.signal.aborted) error.value = t('authUi.admin.money.loadError');
  } finally {
    loading.value = false;
  }
}

async function save(event: Event) {
  if (!report.value || saving.value) return;
  const data = new FormData(event.target as HTMLFormElement);
  const costs: MoneyCosts = { ...report.value.costs };
  for (const field of fields.value)
    costs[field.key] = Math.round(Number(data.get(field.key)) * 100);
  saving.value = true;
  saved.value = false;
  error.value = '';
  try {
    await AdminService.saveMoneyCosts(costs);
    report.value.costs = { ...costs, revision: costs.revision + 1 };
    saved.value = true;
  } catch {
    error.value = t('authUi.admin.money.saveError');
  } finally {
    saving.value = false;
  }
}
onMounted(() => {
  void load();
});
onUnmounted(() => controller.abort());
</script>
