<template>
  <div
    class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10 text-xs text-moon/65"
  >
    <span class="tabular-nums">
      {{ t('authUi.admin.pageRange', { start: pageStart, end: pageEnd, total }) }}
    </span>
    <div class="inline-flex items-center gap-2">
      <Button
        :label="t('authUi.admin.prevPage')"
        icon="pi pi-chevron-left"
        size="small"
        outlined
        :disabled="!hasPrev || loading"
        @click="emit('prevPage')"
      />
      <Button
        :label="t('authUi.admin.nextPage')"
        icon="pi pi-chevron-right"
        icon-pos="right"
        size="small"
        outlined
        :disabled="!hasMore || loading"
        @click="emit('nextPage')"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';

const props = defineProps<{
  offset: number;
  count: number;
  total: number;
  hasPrev: boolean;
  hasMore: boolean;
  loading: boolean;
}>();

const emit = defineEmits<{
  prevPage: [];
  nextPage: [];
}>();

const { t } = useI18n();
const pageStart = computed(() => (props.count === 0 ? 0 : props.offset + 1));
const pageEnd = computed(() => props.offset + props.count);
</script>
