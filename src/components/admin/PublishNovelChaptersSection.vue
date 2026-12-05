<template>
  <div class="space-y-2">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-xs font-semibold text-moon/85 m-0">
        {{
          t('authUi.publish.chaptersHeading', {
            selected: selectedIds.length,
            total: chapters.length,
          })
        }}
      </h3>
      <div class="flex flex-wrap items-center gap-1.5">
        <Button
          :label="t('authUi.publish.selectAllTranslated')"
          size="small"
          outlined
          @click="emit('selectTranslated')"
        />
        <Button
          :label="t('authUi.publish.selectNewlyTranslated')"
          size="small"
          outlined
          @click="emit('selectNewlyTranslated')"
        />
        <Button
          :label="t('authUi.publish.selectAll')"
          size="small"
          text
          @click="emit('selectAll')"
        />
        <Button
          :label="t('authUi.publish.clearSelection')"
          size="small"
          text
          severity="secondary"
          @click="emit('clear')"
        />
      </div>
    </div>

    <div
      class="max-h-60 overflow-y-auto rounded-lg border border-white/10 divide-y divide-white/[0.06]"
    >
      <label
        v-for="ch in chapters"
        :key="ch.id"
        class="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-white/[0.03] cursor-pointer"
      >
        <span class="flex items-center gap-2 min-w-0">
          <input
            type="checkbox"
            :checked="isSelected(ch.id)"
            :disabled="!ch.translatedMarkdown.trim()"
            @change="emit('toggle', ch.id)"
          />
          <span class="font-mono text-moon/50 shrink-0">#{{ ch.chapterNumber }}</span>
          <span class="truncate text-moon/90">{{ ch.title }}</span>
        </span>
        <span class="flex items-center gap-1.5 shrink-0">
          <Tag
            v-if="isPublished(ch.id)"
            :value="t('authUi.publish.chapterPublishedBadge')"
            severity="info"
          />
          <Tag :value="statusLabel(ch)" :severity="statusSeverity(ch)" />
        </span>
      </label>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import Tag from 'primevue/tag';
import type { PreparedChapterPublishItem } from 'src/services/publish-service';

const props = defineProps<{
  chapters: readonly PreparedChapterPublishItem[];
  selectedIds: readonly string[];
  publishedIds: readonly string[];
}>();

const emit = defineEmits<{
  toggle: [id: string];
  selectTranslated: [];
  selectNewlyTranslated: [];
  selectAll: [];
  clear: [];
}>();

const { t } = useI18n();

const isSelected = (id: string) => props.selectedIds.includes(id);
const isPublished = (id: string) => props.publishedIds.includes(id);

const statusLabel = (ch: PreparedChapterPublishItem): string => {
  if (ch.completenessPercent >= 100) return '100%';
  if (ch.completenessPercent > 0) {
    return t('authUi.publish.chapterPartialWarning', { percent: ch.completenessPercent });
  }
  return t('authUi.publish.chapterNoTranslation');
};

const statusSeverity = (ch: PreparedChapterPublishItem): 'success' | 'warn' | 'secondary' => {
  if (ch.completenessPercent >= 100) return 'success';
  if (ch.completenessPercent > 0) return 'warn';
  return 'secondary';
};
</script>
