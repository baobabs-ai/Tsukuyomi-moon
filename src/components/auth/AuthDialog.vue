<template>
  <Dialog
    v-model:visible="visible"
    modal
    :draggable="false"
    :header="dialogHeader"
    class="w-full max-w-md"
  >
    <!-- Signed-in Account View -->
    <div v-if="isAccountMode && authStore.user" class="space-y-4">
      <div class="flex items-center gap-3 p-3 rounded-lg bg-white/5 border border-white/10">
        <div
          class="w-10 h-10 rounded-full flex items-center justify-center bg-emerald-400/20 border border-emerald-400/40 text-emerald-200 font-semibold text-base shrink-0"
        >
          {{ authStore.userInitial }}
        </div>
        <div class="min-w-0 flex-1">
          <div class="text-sm font-medium text-moon/95 truncate">
            {{ authStore.user.displayName }}
          </div>
          <div class="text-xs text-moon/60 truncate">{{ authStore.user.email }}</div>
        </div>
        <span
          class="px-2 py-0.5 text-xs rounded-full bg-primary/20 text-primary-200 border border-primary/30 shrink-0"
        >
          {{ t(getPlanLabelKey(authStore.user.plan)) }}
        </span>
      </div>

      <CloudStorageBar />

      <Message v-if="errorMessage" severity="error" :closable="false">
        {{ errorMessage }}
      </Message>

      <Message v-if="confirmingSignOut" severity="warn" :closable="false">
        <div class="space-y-2 text-xs">
          <p class="m-0">{{ t('authUi.pendingSignOutWarning', { count: pendingCount }) }}</p>
          <div class="flex flex-wrap gap-2">
            <Button
              :label="t('authUi.syncAndSignOut')"
              icon="pi pi-sync"
              size="small"
              :loading="submitting || settingsStore.isSyncing"
              @click="executeLogout(true)"
            />
            <Button
              :label="t('authUi.signOutAnyway')"
              severity="danger"
              outlined
              size="small"
              :disabled="submitting"
              @click="executeLogout(false)"
            />
          </div>
        </div>
      </Message>

      <p v-else class="text-xs text-moon/55 m-0">
        {{ t('authUi.signOutClearsNote') }}
      </p>

      <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
        <div class="flex items-center gap-2">
          <Button
            :label="t('authUi.syncNow')"
            icon="pi pi-sync"
            size="small"
            :loading="settingsStore.isSyncing"
            :disabled="submitting"
            @click="handleSyncNow"
          />
          <Button
            :label="t('authUi.billing.navLabel')"
            icon="pi pi-wallet"
            severity="secondary"
            outlined
            size="small"
            @click="openBilling"
          />
          <Button
            :label="t('authUi.openSyncSettings')"
            icon="pi pi-cog"
            severity="secondary"
            outlined
            size="small"
            @click="openSyncSettings"
          />
        </div>
        <Button
          :label="t('authUi.signOut')"
          icon="pi pi-sign-out"
          severity="danger"
          text
          size="small"
          :disabled="submitting"
          @click="handleSignOutClick"
        />
      </div>
    </div>

    <!-- Sign In / Register View -->
    <form v-else class="space-y-4" @submit.prevent="handleSubmit">
      <p class="text-xs text-moon/65 m-0">
        {{ isRegisterMode ? t('authUi.registerSubtitle') : t('authUi.signInSubtitle') }}
      </p>

      <div
        v-if="isRegisterMode"
        class="flex items-start gap-2 rounded-lg border border-emerald-400/25 bg-emerald-400/10 px-3 py-2 text-xs text-emerald-100"
      >
        <i class="pi pi-sparkles mt-0.5 text-emerald-300 shrink-0" aria-hidden="true" />
        <span>{{ t('authUi.starterTrialNote') }}</span>
      </div>

      <Message v-if="errorMessage" severity="error" :closable="false">
        {{ errorMessage }}
      </Message>

      <div v-if="authStore.providers.google" class="space-y-3">
        <Button
          type="button"
          :label="t('authUi.continueWithGoogle')"
          icon="pi pi-google"
          severity="secondary"
          outlined
          class="w-full"
          :disabled="submitting"
          @click="handleGoogleSignIn"
        />
        <div class="flex items-center gap-2 text-xs text-moon/45">
          <span class="flex-1 h-px bg-white/10" />
          <span>{{ t('authUi.orDivider') }}</span>
          <span class="flex-1 h-px bg-white/10" />
        </div>
      </div>

      <div v-if="isRegisterMode" class="space-y-1.5">
        <label for="auth-display-name" class="block text-xs text-moon/75">
          {{ t('authUi.displayName') }}
        </label>
        <InputText
          id="auth-display-name"
          v-model="displayName"
          :placeholder="t('authUi.displayNamePlaceholder')"
          autocomplete="name"
          class="w-full"
          :disabled="submitting"
        />
      </div>

      <div class="space-y-1.5">
        <label for="auth-email" class="block text-xs text-moon/75">
          {{ t('authUi.email') }}
        </label>
        <InputText
          id="auth-email"
          v-model="email"
          type="email"
          :placeholder="t('authUi.emailPlaceholder')"
          autocomplete="email"
          class="w-full"
          :disabled="submitting"
        />
      </div>

      <div class="space-y-1.5">
        <label for="auth-password" class="block text-xs text-moon/75">
          {{ t('authUi.password') }}
        </label>
        <Password
          v-model="password"
          input-id="auth-password"
          :placeholder="t('authUi.passwordPlaceholder')"
          :feedback="false"
          toggle-mask
          fluid
          :disabled="submitting"
          :input-props="{ autocomplete: isRegisterMode ? 'new-password' : 'current-password' }"
        />
      </div>

      <div v-if="shouldShowTurnstile" class="flex justify-center pt-1">
        <div ref="turnstileContainer" />
      </div>

      <Button
        type="submit"
        :label="isRegisterMode ? t('authUi.registerAction') : t('authUi.signInAction')"
        class="w-full"
        :loading="submitting"
      />

      <div class="text-center pt-1">
        <button
          type="button"
          class="text-xs text-primary-300 hover:underline bg-transparent border-0 cursor-pointer"
          @click="toggleAuthMode"
        >
          {{ isRegisterMode ? t('authUi.switchToLogin') : t('authUi.switchToRegister') }}
        </button>
      </div>
    </form>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import Dialog from 'primevue/dialog';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Password from 'primevue/password';
import Message from 'primevue/message';
import CloudStorageBar from 'src/components/auth/CloudStorageBar.vue';
import { useAIModelsStore } from 'src/stores/ai-models';
import { useAuthStore } from 'src/stores/auth';
import { useCreditsStore } from 'src/stores/credits';
import { useSettingsStore } from 'src/stores/settings';
import { useGistSync } from 'src/composables/useGistUploadWithConflictCheck';
import { useSyncPendingChanges } from 'src/composables/useSyncPendingChanges';
import { useToastWithHistory } from 'src/composables/useToastHistory';
import { AuthService } from 'src/services/auth-service';
import { ensureDefaultManagedModelSeeded } from 'src/services/managed-ai-preset';
import { getPlanLabelKey } from 'src/utils/plan-label';
import { clearStoredReferralCode, getStoredReferralCode } from 'src/utils/referral';
import {
  removeTurnstileWidget,
  renderTurnstileWidget,
  resetTurnstileWidget,
} from 'src/utils/turnstile';

const { t } = useI18n();
const router = useRouter();
const authStore = useAuthStore();
const aiModelsStore = useAIModelsStore();
const creditsStore = useCreditsStore();
const settingsStore = useSettingsStore();
const toast = useToastWithHistory();
const { sync, syncWithResult } = useGistSync();
const { pendingCount, hasPendingChanges } = useSyncPendingChanges();

const email = ref('');
const password = ref('');
const displayName = ref('');
const errorMessage = ref('');
const submitting = ref(false);
const confirmingSignOut = ref(false);

const turnstileContainer = ref<HTMLElement | null>(null);
const turnstileToken = ref('');
const turnstileWidgetId = ref<string | null>(null);
let turnstileRenderSeq = 0;

const visible = computed({
  get: () => authStore.dialogVisible,
  set: (value: boolean) => {
    if (!value) authStore.closeDialog();
  },
});

const isAccountMode = computed(() => authStore.isAuthenticated);
const isRegisterMode = computed(() => !isAccountMode.value && authStore.dialogMode === 'register');
const turnstileSiteKey = computed(() => authStore.providers.turnstileSiteKey ?? null);
const shouldShowTurnstile = computed(
  () => visible.value && isRegisterMode.value && Boolean(turnstileSiteKey.value),
);

const dialogHeader = computed(() => {
  if (isAccountMode.value) return t('authUi.accountTitle');
  return isRegisterMode.value ? t('authUi.registerTitle') : t('authUi.signInTitle');
});

const cleanupTurnstile = () => {
  turnstileRenderSeq += 1;
  removeTurnstileWidget(turnstileWidgetId.value);
  turnstileWidgetId.value = null;
  turnstileToken.value = '';
};

const mountTurnstileIfNeeded = async () => {
  cleanupTurnstile();
  if (!shouldShowTurnstile.value || !turnstileSiteKey.value) return;
  const seq = turnstileRenderSeq;
  await nextTick();
  if (seq !== turnstileRenderSeq || !turnstileContainer.value) return;
  const widgetId = await renderTurnstileWidget(turnstileContainer.value, turnstileSiteKey.value, {
    onSuccess: (token) => {
      turnstileToken.value = token;
    },
    onExpired: () => {
      turnstileToken.value = '';
    },
    onError: () => {
      turnstileToken.value = '';
    },
  });
  if (seq !== turnstileRenderSeq) {
    removeTurnstileWidget(widgetId);
    return;
  }
  turnstileWidgetId.value = widgetId;
};

watch(visible, (open) => {
  if (open) {
    errorMessage.value = '';
    confirmingSignOut.value = false;
  }
});

watch(
  [shouldShowTurnstile, turnstileSiteKey, turnstileContainer],
  ([show, siteKey, el]) => {
    if (!show || !siteKey) {
      cleanupTurnstile();
      return;
    }
    if (!el || turnstileWidgetId.value) return;
    void mountTurnstileIfNeeded();
  },
  { immediate: true },
);

onBeforeUnmount(cleanupTurnstile);

const toggleAuthMode = () => {
  errorMessage.value = '';
  authStore.dialogMode = isRegisterMode.value ? 'login' : 'register';
};

const validateForm = (): boolean => {
  const trimmed = email.value.trim();
  if (!trimmed || !trimmed.includes('@')) {
    errorMessage.value = t('authUi.errors.invalidEmail');
    return false;
  }
  if (password.value.length < 8) {
    errorMessage.value = t('authUi.errors.passwordTooShort');
    return false;
  }
  if (shouldShowTurnstile.value && !turnstileToken.value) {
    errorMessage.value = t('authUi.errors.turnstileRequired');
    return false;
  }
  return true;
};

const resolveAuthErrorMessage = (code?: string, fallback?: string): string => {
  if (code === 'ACCOUNT_DISABLED') return t('authUi.errors.accountDisabled');
  if (code === 'TURNSTILE_FAILED') return t('authUi.errors.turnstileFailed');
  return fallback || t('authUi.errors.authFailed');
};

async function syncAccountModels(registerMode: boolean) {
  // Returning accounts restore their configured models before we consider creating a preset.
  const firstSync = registerMode ? undefined : await syncWithResult().catch(() => undefined);
  const snapshot = await creditsStore.refreshBalance();
  const seeded =
    snapshot &&
    !snapshot.frozen &&
    (await ensureDefaultManagedModelSeeded(
      aiModelsStore,
      snapshot.availableForStarterModelsMicro,
    ));
  if (registerMode || (seeded && firstSync?.success)) await sync();
  void authStore.refreshCloudStatus();
}

function submitCredentials(registerMode: boolean): ReturnType<typeof authStore.register> {
  const credentials = { email: email.value.trim(), password: password.value };
  if (!registerMode) return authStore.login(credentials);
  const referralCode = getStoredReferralCode();
  return authStore.register({
    ...credentials,
    ...(displayName.value.trim() ? { displayName: displayName.value.trim() } : {}),
    ...(turnstileToken.value ? { turnstileToken: turnstileToken.value } : {}),
    ...(referralCode ? { referralCode } : {}),
  });
}

function showWelcome(registerMode: boolean, trialDenied: boolean) {
  const name = authStore.user?.displayName || authStore.user?.email || '';
  toast.add({
    severity: 'success',
    summary: t(registerMode ? 'authUi.registeredSummary' : 'authUi.signedInSummary'),
    detail:
      trialDenied
        ? t('authUi.noStarterGrant')
        : t(registerMode ? 'authUi.registeredDetail' : 'authUi.signedInDetail', { name }),
    life: 4000,
  });
}

const handleSubmit = async () => {
  errorMessage.value = '';
  if (!validateForm()) return;

  const registerMode = isRegisterMode.value;
  submitting.value = true;
  try {
    const result = await submitCredentials(registerMode);

    if (!result.ok) {
      errorMessage.value = resolveAuthErrorMessage(result.code, result.error);
      if (registerMode && turnstileWidgetId.value) {
        turnstileToken.value = '';
        resetTurnstileWidget(turnstileWidgetId.value);
      }
      return;
    }
    if (registerMode) {
      clearStoredReferralCode();
    }
    // A different account was previously used on this device: its data was wiped and the
    // app is reloading into a clean workspace for the new account.
    if (result.reloading) return;

    password.value = '';
    showWelcome(registerMode, result.trialGranted === false);
    authStore.closeDialog();
    await syncAccountModels(registerMode);
  } finally {
    submitting.value = false;
  }
};

const handleGoogleSignIn = () => {
  window.location.href = AuthService.getGoogleAuthUrl(getStoredReferralCode());
};

const handleSyncNow = async () => {
  await sync();
  await authStore.refreshCloudStatus();
};

const openBilling = async () => {
  authStore.closeDialog();
  await router.push('/billing');
};

const openSyncSettings = async () => {
  authStore.closeDialog();
  await router.push('/settings?tab=sync');
};

/**
 * Fail-safe sign-out: local data is only removed after (1) the requested sync actually
 * succeeded and (2) the server confirmed the session was revoked. Otherwise nothing is
 * deleted, the user stays signed in, and the error explains how to retry.
 */
const executeLogout = async (syncFirst: boolean) => {
  submitting.value = true;
  errorMessage.value = '';
  try {
    if (syncFirst) {
      const result = await syncWithResult();
      if (!result.success) {
        errorMessage.value = t('authUi.errors.syncBeforeSignOutFailed');
        return;
      }
    }
    const { ok } = await authStore.logout();
    if (!ok) {
      errorMessage.value = t('authUi.errors.signOutFailed');
      return;
    }
    confirmingSignOut.value = false;
  } finally {
    submitting.value = false;
  }
};

const handleSignOutClick = () => {
  if (hasPendingChanges.value && !confirmingSignOut.value) {
    confirmingSignOut.value = true;
    return;
  }
  void executeLogout(false);
};
</script>
