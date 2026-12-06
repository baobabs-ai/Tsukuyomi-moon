<script setup lang="ts">
import { useI18n } from 'vue-i18n';
const { t: i18nT } = useI18n();

import { computed } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import Button from 'primevue/button';
import { useUiStore } from 'src/stores/ui';
import { useSystemBar } from 'src/composables/layout/useSystemBar';
import ToastHistoryDialog from 'src/components/dialogs/ToastHistoryDialog.vue';
import SyncStatusPanel from 'src/components/sync/SyncStatusPanel.vue';
import TaskCenterChip from 'src/components/task-center/TaskCenterChip.vue';
import NotificationBadge from 'src/components/layout/NotificationBadge.vue';
import AccountChip from 'src/components/auth/AccountChip.vue';
import CreditsPill from 'src/components/billing/CreditsPill.vue';
import { getAssetUrl } from 'src/utils';
import { APP_NAME } from 'src/constants/app';
import { APP_DISPLAY_VERSION } from 'src/constants/build-info';

const router = useRouter();
const route = useRoute();
const ui = useUiStore();

const logoPath = getAssetUrl('icons/android-chrome-512x512.png');

const {
  unreadCount,
  pendingCount,
  syncState,
  toastHistoryRef,
  syncPanelRef,
  toggleHistory,
  toggleSync,
} = useSystemBar();

const isHelpActive = computed(() => route.path.startsWith('/help'));

const openHelp = () => {
  if (ui.rightPanelOpen) ui.closeRightPanel();
  if (!route.path.startsWith('/help')) void router.push('/help');
};
</script>

<template>
  <div class="tsm-sysbar">
    <div class="sys-brand">
      <img :src="logoPath" :alt="APP_NAME.full" />
      <div class="sys-brand-text">
        <span class="sys-brand-name">{{ APP_NAME.en }}</span>
        <span class="sys-brand-version">v{{ APP_DISPLAY_VERSION }}</span>
      </div>
    </div>

    <div class="sys-actions">
      <!-- 任务中心（合并原「AI 思考」入口） -->
      <TaskCenterChip chip-class="tsm-sys-chip" pill-class="pill thinking" compact />

      <!-- Sync -->
      <button
        v-if="syncState === 'syncing'"
        class="tsm-sys-chip pill sync-pending"
        :aria-label="i18nT('libraryUi.syncing')"
        @click="toggleSync"
      >
        <i class="pi pi-spin pi-spinner" aria-hidden="true" />
        <span>{{ i18nT('libraryUi.syncing') }}</span>
      </button>
      <button
        v-else-if="syncState === 'changes'"
        class="tsm-sys-chip pill sync-changes"
        :aria-label="i18nT('libraryUi.changes', { count: pendingCount })"
        @click="toggleSync"
      >
        <i class="pi pi-cloud-upload" aria-hidden="true" />
        <span>{{ i18nT('libraryUi.changes', { count: pendingCount }) }}</span>
      </button>
      <button
        v-else-if="syncState === 'ok'"
        class="tsm-sys-chip pill sync-ok"
        :aria-label="i18nT('libraryUi.synced')"
        @click="toggleSync"
      >
        <i class="pi pi-cloud-check" aria-hidden="true" />
        <span>{{ i18nT('libraryUi.synced') }}</span>
      </button>
      <button
        v-else
        class="tsm-sys-chip"
        :aria-label="i18nT('libraryUi.syncStatus')"
        @click="toggleSync"
      >
        <i class="pi pi-cloud" aria-hidden="true" />
      </button>

      <CreditsPill chip-class="tsm-sys-chip" compact />
      <AccountChip chip-class="tsm-sys-chip" compact />

      <div class="tsm-sys-sep" />

      <!-- Notifications -->
      <button
        class="tsm-sys-chip"
        :aria-label="i18nT('libraryUi.notifications')"
        @click="toggleHistory"
      >
        <i class="pi pi-bell" aria-hidden="true" />
        <NotificationBadge v-if="unreadCount > 0">
          {{ unreadCount > 99 ? '99+' : unreadCount }}
        </NotificationBadge>
      </button>

      <!-- Help -->
      <button
        class="tsm-sys-chip"
        :class="{ active: isHelpActive }"
        :aria-label="i18nT('libraryUi.help')"
        @click="openHelp"
      >
        <i class="pi pi-question-circle" aria-hidden="true" />
      </button>
    </div>

    <!-- Popovers (mounted to body by PrimeVue) -->
    <ToastHistoryDialog ref="toastHistoryRef" />
    <SyncStatusPanel ref="syncPanelRef" />

    <!-- Button refs used by PrimeVue popovers -->
    <Button v-show="false" />
  </div>
</template>

<style scoped>
.tsm-sysbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  background: rgba(8, 10, 13, 0.82);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  flex-shrink: 0;
  position: relative;
  z-index: 6;
  min-height: 48px;
}

.sys-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  font-family:
    'Inter',
    'Noto Sans SC',
    'PingFang SC',
    -apple-system,
    sans-serif;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}

.sys-brand img {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  opacity: 0.96;
  flex-shrink: 0;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.12);
}

.sys-brand-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  line-height: 1.15;
  gap: 2px;
}

.sys-brand-name {
  font-family: 'Source Serif 4', 'Noto Serif JP', 'Songti SC', serif;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: rgba(247, 244, 236, 0.94);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sys-brand-version {
  font-family: 'JetBrains Mono', monospace;
  font-size: 9.5px;
  font-weight: 400;
  color: rgba(174, 183, 198, 0.5);
  letter-spacing: 0.02em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sys-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

/* Chip (icon-only default; pill variant when state is notable) */
.tsm-sys-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 8px;
  border-radius: 9px;
  background: transparent;
  border: 1px solid transparent;
  color: rgba(192, 198, 209, 0.88);
  font-family:
    'Inter',
    'Noto Sans SC',
    'PingFang SC',
    -apple-system,
    sans-serif;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: all 160ms cubic-bezier(0.4, 0, 0.2, 1);
  position: relative;
  flex-shrink: 0;
}

.tsm-sys-chip i {
  font-size: 14px;
  line-height: 1;
}

.tsm-sys-chip:hover {
  background: rgba(255, 255, 255, 0.04);
  color: rgba(247, 244, 236, 1);
}

.tsm-sys-chip.active {
  background: rgba(109, 136, 168, 0.14);
  color: #bac9db;
  border-color: rgba(109, 136, 168, 0.28);
}

/* Pill */
.tsm-sys-chip.pill {
  padding: 0 8px 0 7px;
  background: rgba(109, 136, 168, 0.1);
  border-color: rgba(109, 136, 168, 0.22);
  color: #bac9db;
}

.tsm-sys-chip.pill.thinking {
  background: rgba(140, 165, 195, 0.12);
  border-color: rgba(140, 165, 195, 0.28);
  color: #c9d8ea;
}

.tsm-sys-chip.pill.thinking i {
  color: #a3b7cf;
}

.tsm-sys-chip.pill.sync-ok {
  background: rgba(167, 209, 176, 0.1);
  border-color: rgba(167, 209, 176, 0.25);
  color: #b9d9c1;
}

.tsm-sys-chip.pill.sync-ok i {
  color: #a7d1b0;
}

.tsm-sys-chip.pill.sync-pending {
  background: rgba(234, 192, 123, 0.1);
  border-color: rgba(234, 192, 123, 0.25);
  color: #e8c78a;
}

.tsm-sys-chip.pill.sync-changes {
  background: rgba(234, 192, 123, 0.12);
  border-color: rgba(234, 192, 123, 0.3);
  color: #e8c78a;
}

.tsm-sys-chip.pill.sync-changes i {
  color: #e8c78a;
}

/* Thinking dot (pulsing) */
.tsm-sys-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #a3b7cf;
  box-shadow: 0 0 8px #a3b7cf;
  animation: tsm-sys-pulse 1.6s ease-in-out infinite;
}

@keyframes tsm-sys-pulse {
  0%,
  100% {
    opacity: 0.4;
    transform: scale(0.9);
  }
  50% {
    opacity: 1;
    transform: scale(1.1);
  }
}

.tsm-sys-sep {
  width: 1px;
  height: 18px;
  background: rgba(255, 255, 255, 0.08);
  margin: 0 3px;
}
</style>
