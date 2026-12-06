<template>
  <section class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4">
    <div class="flex items-center justify-between gap-2">
      <h2 class="text-base font-semibold text-moon m-0">
        {{ t('authUi.billing.ledgerTitle') }}
        <span class="text-xs font-normal text-moon/55 ml-1">({{ ledger.total }})</span>
      </h2>
    </div>

    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse text-xs">
        <thead>
          <tr class="border-b border-white/10 text-moon/60">
            <th class="py-2 pr-3 font-medium">{{ t('authUi.billing.ledgerColTime') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.billing.ledgerColType') }}</th>
            <th class="py-2 pl-3 font-medium text-right">
              {{ t('authUi.billing.ledgerColDelta') }}
            </th>
          </tr>
        </thead>
        <tbody v-if="ledger.entries.length > 0">
          <tr
            v-for="entry in ledger.entries"
            :key="entry.txId"
            class="border-b border-white/[0.06]"
          >
            <td class="py-2 pr-3 text-moon/65 tabular-nums whitespace-nowrap">
              {{ formatTimestamp(entry.createdAt) }}
            </td>
            <td class="py-2 px-3 text-moon/90">
              {{ kindLabel(entry.kind) }}
              <span
                v-if="entry.kind === 'usage' && typeof entry.metadata?.model === 'string'"
                class="block text-moon/60"
                >{{ entry.metadata.model }}</span
              >
            </td>
            <td
              class="py-2 pl-3 text-right font-mono tabular-nums whitespace-nowrap"
              :class="deltaClass(entry.totalDeltaMicro)"
            >
              {{ formatSignedCredits(entry.totalDeltaMicro, locale) }}
            </td>
          </tr>
        </tbody>
        <tbody v-else>
          <tr>
            <td colspan="3" class="py-6 text-center text-moon/55">
              {{ t('authUi.billing.ledgerEmpty') }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <OffsetPaginationBar
      v-if="showPagination"
      :offset="offset"
      :count="ledger.entries.length"
      :total="ledger.total"
      :has-prev="hasPrev"
      :has-more="hasMore"
      :loading="loading"
      @prev-page="emit('prevPage')"
      @next-page="emit('nextPage')"
    />
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import OffsetPaginationBar from 'src/components/common/OffsetPaginationBar.vue';
import { formatSignedCredits, type LedgerPage } from 'src/services/billing-service';
import type { MessageKey } from 'src/i18n/types';

const props = defineProps<{
  ledger: LedgerPage;
  offset: number;
  limit: number;
  hasPrev: boolean;
  hasMore: boolean;
  loading: boolean;
}>();

const emit = defineEmits<{
  prevPage: [];
  nextPage: [];
}>();

const { t, locale } = useI18n();

const KIND_KEYS: Record<string, MessageKey> = {
  starter_grant: 'authUi.billing.ledgerKindStarterGrant',
  sub_grant: 'authUi.billing.ledgerKindSubGrant',
  sub_upgrade: 'authUi.billing.ledgerKindSubUpgrade',
  topup: 'authUi.billing.ledgerKindTopUp',
  referral: 'authUi.billing.ledgerKindReferral',
  usage: 'authUi.billing.ledgerKindUsage',
  refund: 'authUi.billing.ledgerKindRefund',
  refund_clawback: 'authUi.billing.ledgerKindRefund',
  dispute: 'authUi.billing.ledgerKindDispute',
  dispute_restore: 'authUi.billing.ledgerKindDisputeRestore',
};

const showPagination = computed(() => props.ledger.total > props.limit || props.offset > 0);

const kindLabel = (kind: string): string => {
  const key = KIND_KEYS[kind];
  return key ? t(key) : kind;
};

const deltaClass = (deltaMicro: number): string => {
  if (deltaMicro > 0) return 'text-emerald-300';
  if (deltaMicro < 0) return 'text-moon/75';
  return 'text-moon/50';
};

const formatTimestamp = (ts: number): string => new Date(ts).toLocaleString(locale.value);
</script>
