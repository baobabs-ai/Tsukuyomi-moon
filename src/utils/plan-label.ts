import type { MessageKey } from 'src/i18n/types';

/**
 * Maps a user's subscription plan tier (`free`, `reader`, `pro`) to its localized i18n message key.
 */
export function getPlanLabelKey(plan: string | null | undefined): MessageKey {
  if (plan === 'pro') return 'authUi.planPro';
  if (plan === 'reader') return 'authUi.planReader';
  return 'authUi.planFree';
}
