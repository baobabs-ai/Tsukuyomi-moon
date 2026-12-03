<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useAuthStore } from 'src/stores/auth';
import { useBooksStore } from 'src/stores/books';
import { getLocalStorageUsage } from 'src/services/local-storage-usage';
import { formatFileSize } from 'src/utils/format';

withDefaults(
  defineProps<{
    collapsed?: boolean;
  }>(),
  { collapsed: false },
);

const { t } = useI18n();
const router = useRouter();
const authStore = useAuthStore();
const booksStore = useBooksStore();

const localBytes = ref<number | null>(null);

const refreshLocalBytes = async () => {
  try {
    const report = await getLocalStorageUsage();
    localBytes.value = report.measuredTotalBytes;
  } catch {
    // Best-effort meter; ignore errors in restricted contexts.
  }
};

onMounted(() => {
  void refreshLocalBytes();
});

watch(
  () => booksStore.books.length,
  () => {
    void refreshLocalBytes();
  },
);

const cloudStatus = computed(() => (authStore.isAuthenticated ? authStore.cloudStatus : null));
const cloudPercent = computed(() => authStore.storagePercent);

const cloudSeverity = computed<'normal' | 'warn' | 'danger'>(() => {
  if (!cloudStatus.value) return 'normal';
  if (cloudPercent.value >= 95) return 'danger';
  if (cloudPercent.value >= 80) return 'warn';
  return 'normal';
});

const cloudLabel = computed(() => {
  const status = cloudStatus.value;
  if (!status) return '';
  return t('authUi.storage.sidebarCloud', {
    used: formatFileSize(status.totalBytes, 1),
    quota: formatFileSize(status.quotaBytes, 0),
  });
});

const localLabel = computed(() =>
  localBytes.value !== null
    ? t('authUi.storage.sidebarLocal', { used: formatFileSize(localBytes.value, 1) })
    : '',
);

const tooltipText = computed(() => {
  const parts = [cloudLabel.value, localLabel.value].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : t('authUi.storage.sidebarTooltip');
});

const openStorageSettings = () => {
  void router.push('/settings?tab=sync');
};
</script>

<template>
  <button
    v-if="collapsed"
    type="button"
    class="storage-rail-btn"
    :class="`storage-rail-btn--${cloudSeverity}`"
    :aria-label="tooltipText"
    :title="tooltipText"
    @click="openStorageSettings"
  >
    <i class="pi pi-database" aria-hidden="true" />
  </button>

  <button
    v-else
    type="button"
    class="storage-pill"
    :class="`storage-pill--${cloudSeverity}`"
    :title="t('authUi.storage.sidebarTooltip')"
    @click="openStorageSettings"
  >
    <div v-if="cloudLabel" class="storage-pill-row">
      <i class="pi pi-cloud storage-pill-icon" aria-hidden="true" />
      <span class="storage-pill-text">{{ cloudLabel }}</span>
    </div>
    <div v-if="cloudLabel" class="storage-pill-track" aria-hidden="true">
      <div class="storage-pill-fill" :style="{ width: `${cloudPercent}%` }" />
    </div>
    <div v-if="localLabel" class="storage-pill-row storage-pill-row--muted">
      <i class="pi pi-database storage-pill-icon" aria-hidden="true" />
      <span class="storage-pill-text">{{ localLabel }}</span>
    </div>
  </button>
</template>

<style scoped>
.storage-pill {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  margin-bottom: 6px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.03);
  color: rgba(244, 241, 234, 0.78);
  text-align: left;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}

.storage-pill:hover {
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(255, 255, 255, 0.14);
}

.storage-pill-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}

.storage-pill-row--muted {
  color: rgba(244, 241, 234, 0.56);
}

.storage-pill-icon {
  font-size: 11px;
  flex-shrink: 0;
  opacity: 0.75;
}

.storage-pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.storage-pill-track {
  width: 100%;
  height: 3px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}

.storage-pill-fill {
  height: 100%;
  border-radius: 999px;
  background: rgba(163, 183, 207, 0.85);
  transition: width 200ms ease;
}

.storage-pill--warn {
  border-color: rgba(245, 158, 11, 0.35);
}

.storage-pill--warn .storage-pill-fill {
  background: #f59e0b;
}

.storage-pill--danger {
  border-color: rgba(239, 68, 68, 0.45);
}

.storage-pill--danger .storage-pill-fill {
  background: #ef4444;
}

.storage-rail-btn {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: rgba(244, 241, 234, 0.65);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease;
}

.storage-rail-btn:hover {
  background: rgba(255, 255, 255, 0.08);
  color: rgba(244, 241, 234, 0.95);
}

.storage-rail-btn--warn {
  color: #f59e0b;
}

.storage-rail-btn--danger {
  color: #ef4444;
}
</style>
