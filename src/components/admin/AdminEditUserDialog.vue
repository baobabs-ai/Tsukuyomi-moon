<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import Dialog from 'primevue/dialog';
import InputNumber from 'primevue/inputnumber';
import Select from 'primevue/select';
import type { AdminUserRow } from 'src/services/admin-service';

const MIB = 1024 * 1024;

const props = defineProps<{
  visible: boolean;
  user: AdminUserRow | null;
  saving: boolean;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
  save: [payload: { userId: string; plan: string; quotaBytes: number | null }];
}>();

const { t } = useI18n();
const selectedPlan = ref('free');
const customQuotaMiB = ref<number | null>(null);

const planOptions = computed(() => [
  { label: t('authUi.planFree'), value: 'free' },
  { label: t('authUi.planReader'), value: 'reader' },
  { label: t('authUi.planPro'), value: 'pro' },
]);

watch(
  () => [props.visible, props.user] as const,
  ([open, user]) => {
    if (!open || !user) return;
    selectedPlan.value = user.plan;
    customQuotaMiB.value =
      user.quotaBytes === null ? null : Math.round(user.quotaBytes / MIB);
  },
  { immediate: true },
);

const header = computed(() =>
  props.user ? t('authUi.admin.editDialogTitle', { email: props.user.email }) : '',
);

const handleSubmit = () => {
  if (!props.user) return;
  const quotaBytes =
    customQuotaMiB.value === null || customQuotaMiB.value === undefined
      ? null
      : Math.max(0, Math.round(customQuotaMiB.value)) * MIB;
  emit('save', {
    userId: props.user.id,
    plan: selectedPlan.value,
    quotaBytes,
  });
};
</script>

<template>
  <Dialog
    :visible="visible"
    modal
    :header="header"
    class="w-full max-w-md"
    @update:visible="(val) => emit('update:visible', val)"
  >
    <div class="space-y-4">
      <div class="space-y-1.5">
        <label for="admin-edit-plan" class="block text-xs font-medium text-moon/80">
          {{ t('authUi.admin.planField') }}
        </label>
        <Select
          id="admin-edit-plan"
          v-model="selectedPlan"
          :options="planOptions"
          option-label="label"
          option-value="value"
          class="w-full"
        />
      </div>

      <div class="space-y-1.5">
        <label for="admin-edit-quota" class="block text-xs font-medium text-moon/80">
          {{ t('authUi.admin.customQuotaField') }}
        </label>
        <InputNumber
          input-id="admin-edit-quota"
          v-model="customQuotaMiB"
          :min="0"
          :max="102400"
          :use-grouping="false"
          class="w-full"
          placeholder="50"
        />
        <p class="text-xs text-moon/55 m-0">
          {{ t('authUi.admin.customQuotaHint') }}
        </p>
      </div>
    </div>

    <template #footer>
      <div class="flex justify-end gap-2">
        <Button
          :label="t('authUi.admin.cancel')"
          severity="secondary"
          outlined
          :disabled="saving"
          @click="emit('update:visible', false)"
        />
        <Button
          :label="t('authUi.admin.save')"
          icon="pi pi-check"
          :loading="saving"
          @click="handleSubmit"
        />
      </div>
    </template>
  </Dialog>
</template>
