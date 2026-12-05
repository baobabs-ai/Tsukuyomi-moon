import { ref, watch } from 'vue';
import { useSettingsStore } from 'src/stores/settings';

export function useQuickStartGuide() {
  const settingsStore = useSettingsStore();
  const quickStartGuideVisible = ref(false);
  const dismissedInSession = ref(false);
  const isPersistingDismiss = ref(false);

  watch(
    [() => settingsStore.isLoaded, () => settingsStore.settings.quickStartDismissed],
    ([isLoaded, quickStartDismissed]) => {
      if (!isLoaded) {
        return;
      }
      quickStartGuideVisible.value = !quickStartDismissed && !dismissedInSession.value;
    },
    { immediate: true },
  );

  const dismissQuickStartGuide = async (): Promise<void> => {
    // Immediately mark dismissed for this session so clicking Close (X) always closes the dialog
    // even if a concurrent settings reload or IDB persistence error occurs.
    dismissedInSession.value = true;
    quickStartGuideVisible.value = false;

    if (isPersistingDismiss.value || settingsStore.settings.quickStartDismissed) {
      return;
    }

    isPersistingDismiss.value = true;
    try {
      await settingsStore.setQuickStartDismissed(true);
    } catch (error) {
      console.error('Failed to persist quick start dismissed state:', error);
    } finally {
      isPersistingDismiss.value = false;
    }
  };

  return {
    quickStartGuideVisible,
    dismissQuickStartGuide,
  };
}
