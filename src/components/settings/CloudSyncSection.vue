<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import InputNumber from 'primevue/inputnumber';
import { useConfirm } from 'primevue/useconfirm';
import CloudStorageBar from 'src/components/auth/CloudStorageBar.vue';
import SettingsSection from 'src/components/settings/form/SettingsSection.vue';
import SettingsField from 'src/components/settings/form/SettingsField.vue';
import SettingsToggleRow from 'src/components/settings/form/SettingsToggleRow.vue';
import { SyncType } from 'src/models/sync';
import { useAuthStore } from 'src/stores/auth';
import { useSettingsStore } from 'src/stores/settings';
import { useAutoSync } from 'src/composables/useAutoSync';
import { useGistSync } from 'src/composables/useGistUploadWithConflictCheck';
import { useToastWithHistory } from 'src/composables/useToastHistory';

const { t, locale } = useI18n();
const authStore = useAuthStore();
const settingsStore = useSettingsStore();
const toast = useToastWithHistory();
const confirm = useConfirm();
const { setupAutoSync, stopAutoSync } = useAutoSync();
const { sync } = useGistSync();

const deletingCloud = ref(false);

const cloudSync = computed(() => settingsStore.cloudSync);
const isAuthed = computed(() => authStore.isAuthenticated);
const isSyncing = computed(() => settingsStore.isSyncing);
const isLocked = computed(() => isSyncing.value || settingsStore.isRestoringSyncSnapshot);
const autoSyncEnabled = computed(() => cloudSync.value.syncInterval > 0);
const intervalMinutes = computed(() =>
  cloudSync.value.syncInterval > 0 ? Math.max(1, Math.floor(cloudSync.value.syncInterval / 60000)) : 2,
);

const lastSyncLabel = computed(() =>
  cloudSync.value.lastSyncTime
    ? t('authUi.cloudSection.lastSync', {
        time: new Date(cloudSync.value.lastSyncTime).toLocaleString(locale.value),
      })
    : undefined,
);

onMounted(() => {
  if (authStore.isAuthenticated) {
    void authStore.refreshCloudStatus();
  }
});

watch(isAuthed, (authed) => {
  if (authed) void authStore.refreshCloudStatus();
});

const handleToggleCloudSync = async (enabled: boolean) => {
  await settingsStore.setCloudSyncEnabled(enabled);
  setupAutoSync();
};

const handleToggleAutoSync = async (enabled: boolean) => {
  stopAutoSync();
  await settingsStore.setSyncInterval(enabled ? intervalMinutes.value * 60000 : 0, SyncType.Cloud);
  setupAutoSync();
};

const handleIntervalChange = async (value: number | null) => {
  const mins = Math.min(1440, Math.max(1, Number(value) || 2));
  await settingsStore.setSyncInterval(mins * 60000, SyncType.Cloud);
  setupAutoSync();
};

const handleCloudSyncNow = async () => {
  await sync(settingsStore.cloudSync);
  await authStore.refreshCloudStatus();
};

const handleDeleteCloudData = () => {
  confirm.require({
    group: 'sync',
    header: t('authUi.cloudSection.deleteConfirmHeader'),
    message: t('authUi.cloudSection.deleteConfirmMessage'),
    icon: 'pi pi-exclamation-triangle',
    rejectProps: { label: t('syncUi.settings.cancel'), severity: 'secondary' },
    acceptProps: { label: t('syncUi.settings.delete'), severity: 'danger' },
    accept: () => {
      void (async () => {
        deletingCloud.value = true;
        try {
          const ok = await authStore.deleteCloudLibrary();
          // deleteCloudLibrary turns Cloud Sync off so the next sync cannot re-upload the library.
          stopAutoSync();
          setupAutoSync();
          toast.add({
            severity: ok ? 'success' : 'error',
            summary: t(ok ? 'authUi.cloudSection.deleteSucceeded' : 'authUi.cloudSection.deleteFailed'),
            ...(ok ? { detail: t('authUi.cloudSection.deleteSucceededDetail') } : {}),
            life: ok ? 6000 : 3500,
          });
        } finally {
          deletingCloud.value = false;
        }
      })();
    },
  });
};
</script>

<template>
  <SettingsSection
    v-if="authStore.backendAvailable"
    :title="t('authUi.cloudSection.title')"
    :description="lastSyncLabel ?? t('authUi.cloudSection.description')"
  >
    <div v-if="!isAuthed" class="space-y-3">
      <p class="text-sm text-moon/70 m-0">
        {{ t('authUi.cloudSection.signedOutHint') }}
      </p>
      <div class="flex flex-wrap gap-2">
        <Button
          :label="t('authUi.signIn')"
          icon="pi pi-sign-in"
          @click="authStore.openDialog('login')"
        />
        <Button
          :label="t('authUi.createAccount')"
          icon="pi pi-user-plus"
          outlined
          @click="authStore.openDialog('register')"
        />
      </div>
    </div>

    <div v-else class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 text-sm text-moon/85">
        <span>{{ t('authUi.cloudSection.signedInAs', { email: authStore.user?.email ?? '' }) }}</span>
        <Button
          :label="t('authUi.account')"
          icon="pi pi-user"
          size="small"
          outlined
          @click="authStore.openDialog('account')"
        />
      </div>

      <SettingsToggleRow
        input-id="cloud-sync-enabled"
        :label="t('authUi.cloudSection.enable')"
        :model-value="cloudSync.enabled"
        :disabled="isLocked"
        @update:model-value="handleToggleCloudSync"
      />

      <SettingsToggleRow
        input-id="cloud-auto-sync-enabled"
        :label="t('authUi.cloudSection.autoSync')"
        :model-value="autoSyncEnabled"
        :disabled="!cloudSync.enabled || isLocked"
        @update:model-value="handleToggleAutoSync"
      />

      <SettingsField
        v-if="autoSyncEnabled && cloudSync.enabled"
        :label="t('authUi.cloudSection.interval')"
        input-id="cloud-sync-interval"
        :hint="t('authUi.cloudSection.intervalHint', { minutes: intervalMinutes })"
      >
        <InputNumber
          input-id="cloud-sync-interval"
          :model-value="intervalMinutes"
          :min="1"
          :max="1440"
          show-buttons
          button-layout="horizontal"
          class="w-40"
          :disabled="isLocked"
          @focus="stopAutoSync"
          @update:model-value="handleIntervalChange"
        />
      </SettingsField>

      <CloudStorageBar v-if="authStore.cloudStatus" show-policy-notice />

      <p class="text-xs text-moon/60 m-0">
        <i class="pi pi-lock mr-1" aria-hidden="true" />{{ t('authUi.cloudSection.keysStayLocal') }}
      </p>

      <div class="flex flex-wrap items-center gap-2 pt-1">
        <Button
          :label="t('authUi.syncNow')"
          icon="pi pi-sync"
          :disabled="!cloudSync.enabled || isLocked"
          :loading="isSyncing"
          @click="handleCloudSyncNow"
        />
        <Button
          :label="t('authUi.cloudSection.deleteButton')"
          icon="pi pi-trash"
          severity="danger"
          outlined
          :disabled="isLocked || deletingCloud"
          :loading="deletingCloud"
          @click="handleDeleteCloudData"
        />
      </div>
    </div>
  </SettingsSection>
</template>
