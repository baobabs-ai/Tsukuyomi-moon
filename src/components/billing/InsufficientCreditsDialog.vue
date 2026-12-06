<template>
  <Dialog
    v-model:visible="visible"
    modal
    :draggable="false"
    :header="dialogHeader"
    class="w-full max-w-md"
  >
    <div class="space-y-4 text-sm text-moon/85">
      <Message :severity="isFrozen ? 'error' : 'warn'" :closable="false">
        {{ primaryDescription }}
      </Message>

      <div
        v-if="creditsStore.wallet"
        class="rounded-lg border border-white/10 bg-white/5 p-3 space-y-1.5 text-xs"
      >
        <div class="text-moon/55 font-medium">{{ t('authUi.credits.dialogBalanceLabel') }}</div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-moon/70">{{ t('authUi.credits.starterBucket') }}</span>
          <span class="font-medium tabular-nums">{{
            displayCredits(creditsStore.wallet.starterBalanceMicro)
          }}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-moon/70">{{ t('authUi.credits.monthlyBucket') }}</span>
          <span class="font-medium tabular-nums">{{
            displayCredits(creditsStore.wallet.subBalanceMicro)
          }}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-moon/70">{{ t('authUi.credits.topupBucket') }}</span>
          <span class="font-medium tabular-nums">{{
            displayCredits(creditsStore.wallet.topupBalanceMicro)
          }}</span>
        </div>
        <div
          v-if="creditsStore.wallet.activeHoldsMicro"
          class="flex items-center justify-between gap-2"
        >
          <span>{{ t('authUi.credits.dialogHeld') }}</span>
          <span class="tabular-nums">{{
            displayCredits(creditsStore.wallet.activeHoldsMicro)
          }}</span>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-white/10">
        <Button
          :label="t('authUi.credits.switchToByok')"
          icon="pi pi-key"
          size="small"
          outlined
          @click="goToModels"
        />
        <Button
          :label="t('authUi.billing.navLabel')"
          icon="pi pi-wallet"
          size="small"
          @click="goToBilling"
        />
        <Button
          :label="t('authUi.credits.close')"
          size="small"
          text
          severity="secondary"
          @click="visible = false"
        />
      </div>
    </div>
  </Dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import Button from 'primevue/button';
import Dialog from 'primevue/dialog';
import Message from 'primevue/message';
import { useCreditsStore } from 'src/stores/credits';
import { formatCredits } from 'src/services/billing-service';

const { t, locale } = useI18n();
const router = useRouter();
const creditsStore = useCreditsStore();

const visible = computed({
  get: () => creditsStore.insufficientCreditsDialogVisible,
  set: (value: boolean) => {
    if (!value) creditsStore.closeInsufficientCreditsDialog();
  },
});

const ctx = computed(() => creditsStore.insufficientCreditsContext);
const isFrozen = computed(() => ctx.value?.code === 'AI_ACCOUNT_FROZEN' || creditsStore.isFrozen);

const displayCredits = (micro: number) => formatCredits(micro, locale.value, true);

const dialogHeader = computed(() =>
  isFrozen.value ? t('authUi.credits.dialogFrozenTitle') : t('authUi.credits.dialogTitle'),
);

const primaryDescription = computed(() => {
  if (isFrozen.value) return t('authUi.credits.dialogFrozenHint');
  const wallet = creditsStore.wallet;
  if (wallet && creditsStore.hasStarterOnlyCredits && ctx.value?.starterEligible === false) {
    return t('authUi.credits.dialogStarterOnlyHint', {
      starter: displayCredits(wallet.starterBalanceMicro),
      model: ctx.value.model || t('aiUi.managedProvider'),
    });
  }
  if (ctx.value?.requiredMicro && wallet) {
    const available =
      ctx.value.starterEligible === false
        ? wallet.availableForStandardMicro
        : wallet.availableForStarterModelsMicro;
    return t('authUi.credits.dialogRequiredHint', {
      required: displayCredits(ctx.value.requiredMicro),
      available: displayCredits(available),
    });
  }
  return t('authUi.credits.dialogEmptyHint');
});

const goToModels = async () => {
  creditsStore.closeInsufficientCreditsDialog();
  await router.push('/ai');
};

const goToBilling = async () => {
  creditsStore.closeInsufficientCreditsDialog();
  await router.push('/billing');
};
</script>
