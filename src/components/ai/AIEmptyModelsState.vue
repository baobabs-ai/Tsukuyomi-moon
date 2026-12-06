<template>
  <div :class="containerClass">
    <i :class="iconClass" aria-hidden="true" />
    <p :class="messageClass">{{ message }}</p>
    <div v-if="showActions" class="flex flex-wrap items-center justify-center gap-2 mt-4">
      <Button
        :label="t('aiUi.addByok')"
        icon="pi pi-plus"
        class="p-button-primary"
        @click="emit('addFirst')"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';

const props = withDefaults(
  defineProps<{
    message: string;
    showActions: boolean;
    variant?: 'desktop' | 'tablet';
  }>(),
  { variant: 'desktop' },
);

const emit = defineEmits<{
  addFirst: [];
}>();

const { t } = useI18n();

const containerClass = computed(() =>
  props.variant === 'tablet' ? 'ait-empty' : 'ai-empty-state',
);
const iconClass = computed(() =>
  props.variant === 'tablet'
    ? 'pi pi-sparkles ait-empty-icon'
    : 'pi pi-sparkles text-4xl text-moon/50 mb-4',
);
const messageClass = computed(() => (props.variant === 'tablet' ? '' : 'text-moon/70'));
</script>
