<template>
  <section class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4">
    <div>
      <h2 class="text-base font-semibold text-moon m-0">
        {{ t('authUi.billing.referralsTitle') }}
      </h2>
      <p class="text-xs text-moon/65 mt-1 mb-0">{{ referralSubtitle }}</p>
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <InputText :model-value="referrals.shareUrl" readonly size="small" class="flex-1 min-w-56" />
      <Button
        :label="t('authUi.billing.referralCopy')"
        :icon="copied ? 'pi pi-check' : 'pi pi-copy'"
        size="small"
        outlined
        @click="emit('copy')"
      />
    </div>

    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
      <div class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div class="text-moon/55">{{ t('authUi.billing.referralSignedUp') }}</div>
        <div class="text-lg font-semibold text-moon tabular-nums mt-0.5">
          {{ referrals.counts.signedUp }}
        </div>
      </div>
      <div class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div class="text-moon/55">
          {{ t('authUi.billing.referralVesting', { days: referrals.vestingDays }) }}
        </div>
        <div class="text-lg font-semibold text-moon tabular-nums mt-0.5">
          {{ referrals.counts.pendingVesting }}
        </div>
      </div>
      <div class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div class="text-moon/55">{{ t('authUi.billing.referralCredited') }}</div>
        <div class="text-lg font-semibold text-emerald-300 tabular-nums mt-0.5">
          {{ referrals.counts.granted }}
        </div>
      </div>
      <div class="rounded-lg border border-white/10 bg-white/[0.02] p-3">
        <div class="text-moon/55">{{ t('authUi.billing.referralEarned') }}</div>
        <div class="text-lg font-semibold text-emerald-300 tabular-nums mt-0.5">
          {{ formatCredits(referrals.totalEarnedMicro, locale) }}
        </div>
      </div>
    </div>

    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse text-xs">
        <thead>
          <tr class="border-b border-white/10 text-moon/60">
            <th class="py-2 pr-3 font-medium">{{ t('authUi.billing.referralColFriend') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.billing.referralColStatus') }}</th>
            <th class="py-2 px-3 font-medium">{{ t('authUi.billing.referralColReward') }}</th>
            <th class="py-2 pl-3 font-medium text-right">
              {{ t('authUi.billing.referralColDate') }}
            </th>
          </tr>
        </thead>
        <tbody v-if="referrals.referrals.length > 0">
          <tr
            v-for="item in referrals.referrals"
            :key="item.id"
            class="border-b border-white/[0.06]"
          >
            <td class="py-2 pr-3 text-moon/90 font-mono">{{ item.maskedEmail }}</td>
            <td class="py-2 px-3">
              <Tag :value="statusLabel(item.status)" :severity="statusSeverity(item.status)" />
            </td>
            <td class="py-2 px-3 tabular-nums text-moon/85">
              {{ formatCredits(item.referrerRewardMicro, locale) }}
            </td>
            <td class="py-2 pl-3 text-right text-moon/60 tabular-nums whitespace-nowrap">
              {{ formatDate(item.grantedAt ?? item.vestsAt ?? item.createdAt) }}
            </td>
          </tr>
        </tbody>
        <tbody v-else>
          <tr>
            <td colspan="4" class="py-5 text-center text-moon/55">
              {{ t('authUi.billing.referralEmpty') }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <p class="text-[11px] text-moon/50 m-0">{{ t('authUi.billing.referralAntiAbuse') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Tag from 'primevue/tag';
import {
  formatCredits,
  formatUsdFromCents,
  type ReferralItemDto,
  type ReferralSummaryDto,
} from 'src/services/billing-service';

const props = defineProps<{
  referrals: ReferralSummaryDto;
  copied: boolean;
}>();

const emit = defineEmits<{ copy: [] }>();

const { t, locale } = useI18n();

const referralSubtitle = computed(() =>
  t('authUi.billing.referralsSubtitle', {
    minPrice: formatUsdFromCents(props.referrals.minQualifyingPaymentCents),
    referrerCredits: formatCredits(props.referrals.referrerRewardMicro, locale.value),
    refereeCredits: formatCredits(props.referrals.refereeRewardMicro, locale.value),
    days: props.referrals.vestingDays,
  }),
);

const statusLabel = (status: ReferralItemDto['status']): string => {
  switch (status) {
    case 'pending_vesting':
      return t('authUi.billing.referralStatusPendingVesting');
    case 'granted':
      return t('authUi.billing.referralStatusGranted');
    case 'cancelled':
      return t('authUi.billing.referralStatusCancelled');
    case 'rejected':
      return t('authUi.billing.referralStatusRejected');
    case 'signed_up':
    default:
      return t('authUi.billing.referralStatusSignedUp');
  }
};

const statusSeverity = (
  status: ReferralItemDto['status'],
): 'success' | 'info' | 'warn' | 'danger' | 'secondary' => {
  switch (status) {
    case 'granted':
      return 'success';
    case 'pending_vesting':
      return 'info';
    case 'cancelled':
      return 'warn';
    case 'rejected':
      return 'danger';
    case 'signed_up':
    default:
      return 'secondary';
  }
};

const formatDate = (ts: number): string => new Date(ts).toLocaleDateString(locale.value);
</script>
