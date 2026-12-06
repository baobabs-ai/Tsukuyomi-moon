<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAuthStore } from 'src/stores/auth';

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

const { t } = useI18n();
const authStore = useAuthStore();

const visible = computed(() => authStore.backendAvailable);
const isAuthed = computed(() => authStore.isAuthenticated);
const buttonLabel = computed(() =>
  isAuthed.value
    ? authStore.user?.displayName || authStore.user?.email || t('authUi.account')
    : t('authUi.signIn'),
);
const ariaLabel = computed(() =>
  isAuthed.value ? `${t('authUi.account')}: ${buttonLabel.value}` : t('authUi.signIn'),
);

const handleClick = () => {
  authStore.openDialog(isAuthed.value ? 'account' : 'login');
};
</script>

<template>
  <button
    v-if="visible"
    type="button"
    :class="[props.chipClass, isAuthed ? 'pill account-chip-authed' : 'account-chip-guest']"
    :aria-label="ariaLabel"
    :title="ariaLabel"
    @click="handleClick"
  >
    <span v-if="isAuthed" class="account-chip-avatar" aria-hidden="true">
      {{ authStore.userInitial }}
    </span>
    <i v-else class="pi pi-user" aria-hidden="true" />
    <span v-if="!props.compact" class="account-chip-label">{{ buttonLabel }}</span>
  </button>
</template>

<style scoped>
.account-chip-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: rgba(167, 209, 176, 0.22);
  border: 1px solid rgba(167, 209, 176, 0.45);
  color: #cde8d3;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  flex-shrink: 0;
}

.account-chip-label {
  font-size: 12.5px;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
