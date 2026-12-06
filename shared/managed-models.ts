export const MIN_MANAGED_HOLD_MICRO = 1_000;
export const DEFAULT_MANAGED_MODEL_ID = 'google/gemini-3.6-flash';

// Saved presets and older clients still refer to the original OpenRouter IDs.
const retiredManagedIds = new Map([
  ['google/gemini-2.5-flash', DEFAULT_MANAGED_MODEL_ID],
  ['google/gemini-2.5-pro', 'google/gemini-4-hydrogen'],
  ['anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4.6'],
  ['deepseek/deepseek-chat-v3-0324', 'deepseek/deepseek-v4.1-flash'],
]);

export function currentManagedModelId(id: string): string {
  return retiredManagedIds.get(id) ?? id;
}
