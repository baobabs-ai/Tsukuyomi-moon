<template>
  <button
    v-if="visible"
    type="button"
    :class="[props.chipClass, pillToneClass]"
    :aria-label="ariaLabel"
    :title="ariaLabel"
    @click="togglePopover"
  >
    <i :class="pillIcon" aria-hidden="true" />
    <span class="credits-pill-label">{{ pillLabel }}</span>
  </button>

  <Popover ref="popoverRef">
    <div v-if="creditsStore.wallet" class="w-72 space-y-3 p-1 text-xs text-moon/85">
      <div class="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
        <span class="font-semibold text-moon">{{ t('authUi.credits.popoverTitle') }}</span>
        <Button
          icon="pi pi-refresh"
          text
          rounded
          size="small"
          :loading="creditsStore.loading"
          :aria-label="t('authUi.credits.refresh')"
          @click="handleRefresh"
        />
      </div>

      <Message v-if="creditsStore.isFrozen" severity="error" :closable="false">
        {{ t('authUi.credits.frozenNotice') }}
      </Message>

      <div class="rounded-lg bg-white/5 border border-white/10 px-3 py-2">
        <div class="text-base font-semibold text-moon tabular-nums">
          {{ formattedTotalCredits }}
        </div>
        <div class="text-[11px] text-moon/60 mt-0.5">
          {{
            t('authUi.credits.availableSummary', {
              credits: formattedTotalCredits,
              chapters: creditsStore.estimatedChaptersRemaining,
            })
          }}
        </div>
      </div>

      <div class="space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <span class="text-moon/65">{{ t('authUi.credits.starterBucket') }}</span>
          <span class="font-medium tabular-nums">{{ formattedStarterCredits }}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-moon/65">{{ t('authUi.credits.monthlyBucket') }}</span>
          <span class="font-medium tabular-nums">{{ formattedMonthlyCredits }}</span>
        </div>
        <div v-if="monthlyExpiryLabel" class="text-[11px] text-moon/50 text-right -mt-1">
          {{ monthlyExpiryLabel }}
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-moon/65">{{ t('authUi.credits.topupBucket') }}</span>
          <span class="font-medium tabular-nums">{{ formattedTopupCredits }}</span>
        </div>
        <div
          v-if="creditsStore.wallet.activeHoldsMicro > 0"
          class="flex items-center justify-between gap-2 text-amber-200/80"
        >
          <span>{{ t('authUi.credits.activeHolds') }}</span>
          <span class="tabular-nums">{{ formattedHoldsCredits }}</span>
        </div>
      </div>

      <div class="flex items-center justify-between gap-2 border-t border-white/10 pt-2">
        <Button
          :label="t('authUi.credits.openModels')"
          icon="pi pi-microchip-ai"
          size="small"
          outlined
          @click="goToModels"
        />
        <Button
          :label="t('authUi.billing.navLabel')"
          icon="pi pi-wallet"
          size="small"
          severity="secondary"
          outlined
          @click="goToBilling"
        />
      </div>
    </div>
  </Popover>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import Button from 'primevue/button';
import Message from 'primevue/message';
import Popover from 'primevue/popover';
import { useAuthStore } from 'src/stores/auth';
import { useCreditsStore } from 'src/stores/credits';
import { formatCredits } from 'src/services/billing-service';

const props = withDefaults(
  defineProps<{
    chipClass?: string;
    compact?: boolean;
  }>(),
  {
    chipClass: 'system-bar-chip dsk-chip',
    compact: false,
  },
);

const { t, locale } = useI18n();
const router = useRouter();
const authStore = useAuthStore();
const creditsStore = useCreditsStore();

const popoverRef = ref<InstanceType<typeof Popover> | null>(null);

const visible = computed(() => authStore.isAuthenticated && creditsStore.wallet !== null);
const formattedTotalCredits = computed(() =>
  formatCredits(creditsStore.totalAvailableMicro, locale.value),
);
const formattedStarterCredits = computed(() =>
  formatCredits(creditsStore.wallet?.starterBalanceMicro ?? 0, locale.value),
);
const formattedMonthlyCredits = computed(() =>
  formatCredits(creditsStore.wallet?.subBalanceMicro ?? 0, locale.value),
);
const formattedTopupCredits = computed(() =>
  formatCredits(creditsStore.wallet?.topupBalanceMicro ?? 0, locale.value),
);
const formattedHoldsCredits = computed(() =>
  formatCredits(creditsStore.wallet?.activeHoldsMicro ?? 0, locale.value),
);

const monthlyExpiryLabel = computed(() => {
  const wallet = creditsStore.wallet;
  if (!wallet || wallet.subBalanceMicro <= 0 || wallet.subExpiresAt <= 0) return '';
  return t('authUi.credits.monthlyExpires', {
    date: new Date(wallet.subExpiresAt).toLocaleDateString(locale.value),
  });
});

const pillIcon = computed(() => (creditsStore.isFrozen ? 'pi pi-ban' : 'pi pi-bolt'));

const pillToneClass = computed(() => {
  if (creditsStore.isFrozen) return 'pill credits-pill credits-pill--danger';
  if (creditsStore.totalAvailableCredits <= 0) return 'pill credits-pill credits-pill--warn';
  return 'pill credits-pill';
});

const pillLabel = computed(() => {
  if (creditsStore.isFrozen) return t('authUi.credits.pillFrozen');
  if (props.compact || creditsStore.totalAvailableCredits <= 0) {
    return t('authUi.credits.pillShort', { credits: formattedTotalCredits.value });
  }
  return t('authUi.credits.pillWithChapters', {
    credits: formattedTotalCredits.value,
    chapters: creditsStore.estimatedChaptersRemaining,
  });
});

const ariaLabel = computed(() =>
  t('authUi.credits.pillAria', { credits: formattedTotalCredits.value }),
);

const togglePopover = (event: Event) => {
  popoverRef.value?.toggle(event);
  void creditsStore.refreshBalance();
};

const handleRefresh = () => {
  void creditsStore.refreshBalance();
};

const goToModels = async () => {
  popoverRef.value?.hide();
  await router.push('/ai');
};

const goToBilling = async () => {
  popoverRef.value?.hide();
  await router.push('/billing');
};
</script>

<style scoped>
.credits-pill {
  background: rgba(167, 209, 176, 0.1);
  border-color: rgba(167, 209, 176, 0.25);
  color: #cde8d3;
}

.credits-pill--warn {
  background: rgba(234, 192, 123, 0.12);
  border-color: rgba(234, 192, 123, 0.3);
  color: #e8c78a;
}

.credits-pill--danger {
  background: rgba(239, 68, 68, 0.14);
  border-color: rgba(239, 68, 68, 0.35);
  color: #fca5a5;
}

.credits-pill-label {
  font-family: 'JetBrains Mono', monospace;
  font-size: 10.5px;
  white-space: nowrap;
}
</style>
