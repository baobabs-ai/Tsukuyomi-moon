<template>
  <AdaptiveDialog
    :visible="visible"
    :header="t('authUi.publish.dialogTitle')"
    desktop-width="860px"
    desktop-height="88vh"
    :closable="!submitting"
    @update:visible="(val) => emit('update:visible', val)"
  >
    <div v-if="loadingStatus" class="py-10 text-center text-sm text-moon/70">
      {{ t('authUi.publish.loadingStatus') }}
    </div>

    <div v-else-if="publishResult" class="space-y-4 py-2">
      <Message severity="success" :closable="false">
        <div class="space-y-1.5 text-xs">
          <div class="font-semibold text-sm">{{ t('authUi.publish.successTitle') }}</div>
          <p class="m-0">
            {{
              t('authUi.publish.successDetail', {
                number: publishResult.prNumber,
                branch: publishResult.branchName,
                count: publishResult.filesCreated.length,
              })
            }}
          </p>
        </div>
      </Message>
      <div class="flex flex-wrap items-center gap-2">
        <a
          :href="publishResult.prUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="inline-flex items-center gap-2 rounded-lg border border-emerald-400/35 bg-emerald-400/15 px-3 py-2 text-xs font-medium text-emerald-100 no-underline hover:bg-emerald-400/25"
        >
          <i class="pi pi-github" aria-hidden="true" />
          <span>{{ t('authUi.publish.viewPr') }} (#{{ publishResult.prNumber }})</span>
          <i class="pi pi-external-link text-[11px]" aria-hidden="true" />
        </a>
      </div>
    </div>

    <div v-else class="space-y-4">
      <Message v-if="status && !status.configured" severity="warn" :closable="false">
        {{ t('authUi.publish.notConfiguredNotice') }}
      </Message>

      <div
        v-if="previousPrUrl"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-moon/75"
      >
        <span>
          {{
            t('authUi.publish.previousPrHint', {
              repo: status?.record?.repo ?? '',
              number: status?.record?.lastPrNumber ?? '',
            })
          }}
        </span>
        <a
          :href="previousPrUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary-300 hover:underline"
        >
          {{ t('authUi.publish.viewPr') }}
        </a>
      </div>

      <Message v-if="errorMessage" severity="error" :closable="false">
        {{ errorMessage }}
      </Message>

      <div class="flex items-center gap-2 border-b border-white/10 pb-2">
        <Button
          :label="t('authUi.publish.tabForm')"
          size="small"
          :outlined="activeTab !== 'form'"
          @click="activeTab = 'form'"
        />
        <Button
          :label="t('authUi.publish.tabPreview')"
          size="small"
          :outlined="activeTab !== 'preview'"
          @click="activeTab = 'preview'"
        />
      </div>

      <div v-if="activeTab === 'form'" class="space-y-4">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div class="space-y-1">
            <label for="publish-novel-title" class="block text-moon/75">
              {{ t('authUi.publish.fieldTitle') }}
            </label>
            <InputText id="publish-novel-title" v-model="title" size="small" class="w-full" />
          </div>

          <div class="space-y-1">
            <label for="publish-novel-slug" class="block text-moon/75">
              {{ t('authUi.publish.fieldSlug') }}
            </label>
            <InputText
              id="publish-novel-slug"
              v-model="slug"
              size="small"
              class="w-full font-mono"
              @input="slugTouched = true"
            />
            <span class="block text-[11px] text-moon/50">{{
              t('authUi.publish.fieldSlugHint')
            }}</span>
          </div>

          <div class="space-y-1">
            <label for="publish-novel-author" class="block text-moon/75">
              {{ t('authUi.publish.fieldAuthor') }}
            </label>
            <InputText id="publish-novel-author" v-model="author" size="small" class="w-full" />
          </div>

          <div class="space-y-1">
            <label for="publish-novel-translator" class="block text-moon/75">
              {{ t('authUi.publish.fieldTranslator') }}
            </label>
            <InputText
              id="publish-novel-translator"
              v-model="translator"
              size="small"
              class="w-full"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-moon/75">{{ t('authUi.publish.fieldOriginalLang') }}</label>
            <Select
              v-model="originalLang"
              :options="originalLangOptions"
              option-label="label"
              option-value="value"
              size="small"
              class="w-full"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-moon/75">{{ t('authUi.publish.fieldStatus') }}</label>
            <Select
              v-model="releaseStatus"
              :options="statusOptions"
              option-label="label"
              option-value="value"
              size="small"
              class="w-full"
            />
          </div>

          <div class="space-y-1">
            <label for="publish-novel-genres" class="block text-moon/75">
              {{ t('authUi.publish.fieldGenres') }}
            </label>
            <InputText id="publish-novel-genres" v-model="genresText" size="small" class="w-full" />
          </div>

          <div class="space-y-1">
            <label for="publish-novel-tags" class="block text-moon/75">
              {{ t('authUi.publish.fieldTags') }}
            </label>
            <InputText id="publish-novel-tags" v-model="tagsText" size="small" class="w-full" />
          </div>
        </div>

        <div class="space-y-1 text-xs">
          <label for="publish-novel-synopsis" class="block text-moon/75">
            {{ t('authUi.publish.fieldSynopsis') }}
          </label>
          <Textarea
            id="publish-novel-synopsis"
            v-model="description"
            rows="3"
            class="w-full text-xs"
          />
        </div>

        <div class="flex flex-wrap items-center gap-4 text-xs text-moon/80">
          <label class="inline-flex items-center gap-2 cursor-pointer">
            <input v-model="featured" type="checkbox" />
            <span>{{ t('authUi.publish.fieldFeatured') }}</span>
          </label>
          <label class="inline-flex items-center gap-2 cursor-pointer">
            <input v-model="includeBilingualZh" type="checkbox" />
            <span>{{ t('authUi.publish.fieldBilingualZh') }}</span>
          </label>
        </div>

        <div class="rounded-lg border border-white/10 bg-white/[0.02] p-3 space-y-2 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-moon/75">{{ t('authUi.publish.coverLabel') }}</span>
            <div class="flex items-center gap-2">
              <label
                class="inline-flex items-center gap-1.5 rounded border border-white/15 px-2.5 py-1 cursor-pointer hover:bg-white/5"
              >
                <i class="pi pi-image" aria-hidden="true" />
                <span>{{ t('authUi.publish.coverUpload') }}</span>
                <input
                  type="file"
                  accept="image/webp,image/jpeg,image/png"
                  class="hidden"
                  @change="handleCoverFileChange"
                />
              </label>
              <Button
                v-if="coverPayload"
                :label="t('authUi.publish.coverClear')"
                size="small"
                text
                severity="secondary"
                @click="clearCover"
              />
            </div>
          </div>
          <div v-if="coverSummaryText" class="text-[11px] text-emerald-300">
            {{ coverSummaryText }}
          </div>
          <div v-else-if="coverCrossOriginSkipped" class="text-[11px] text-amber-200/80">
            {{ t('authUi.publish.coverSkipped') }}
          </div>
        </div>

        <PublishNovelChaptersSection
          :chapters="preparedChapters"
          :selected-ids="selectedChapterIds"
          :published-ids="publishedChapterIds"
          @toggle="toggleChapter"
          @select-translated="selectAllTranslated"
          @select-newly-translated="selectNewlyTranslated"
          @select-all="selectAllWithTranslation"
          @clear="selectedChapterIds = []"
        />
      </div>

      <div v-else class="space-y-4 text-xs">
        <div class="space-y-1">
          <div class="font-semibold text-moon/80">
            {{ t('authUi.publish.previewIndexHeading') }}
          </div>
          <pre
            class="max-h-56 overflow-auto rounded-lg border border-white/10 bg-black/40 p-3 font-mono text-[11px] text-moon/85 whitespace-pre-wrap"
            >{{ indexPreview }}</pre>
        </div>
        <div class="space-y-1">
          <div class="font-semibold text-moon/80">
            {{ t('authUi.publish.previewChapterHeading') }}
          </div>
          <pre
            v-if="firstSelectedChapter"
            class="max-h-60 overflow-auto rounded-lg border border-white/10 bg-black/40 p-3 font-mono text-[11px] text-moon/85 whitespace-pre-wrap"
            >{{ firstSelectedChapter.translatedMarkdown }}</pre>
          <p v-else class="text-moon/55 m-0">{{ t('authUi.publish.previewEmpty') }}</p>
        </div>
      </div>
    </div>

    <template #footer>
      <div class="flex items-center justify-end gap-2">
        <Button
          :label="
            publishResult ? t('authUi.publish.closeAction') : t('authUi.publish.cancelAction')
          "
          size="small"
          severity="secondary"
          outlined
          :disabled="submitting"
          @click="emit('update:visible', false)"
        />
        <Button
          v-if="!publishResult"
          :label="t('authUi.publish.submitAction')"
          icon="pi pi-send"
          size="small"
          :disabled="submitDisabled"
          :loading="submitting"
          @click="handleSubmit"
        />
      </div>
    </template>
  </AdaptiveDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import InputText from 'primevue/inputtext';
import Message from 'primevue/message';
import Select from 'primevue/select';
import Textarea from 'primevue/textarea';
import AdaptiveDialog from 'src/components/layout/AdaptiveDialog.vue';
import PublishNovelChaptersSection from './PublishNovelChaptersSection.vue';
import type { Chapter, Novel } from 'src/models/novel';
import { ChapterContentService } from 'src/services/chapter-content-service';
import {
  PublishService,
  buildChapterPublishPayload,
  buildIndexPreviewMarkdown,
  compressCoverToWebP,
  isValidNovelSlug,
  slugifyNovelTitle,
  type PreparedChapterPublishItem,
  type PublishCoverPayload,
  type PublishNovelResponse,
  type PublishNovelStatus,
  type PublishOriginalLang,
  type PublishStatusResponse,
} from 'src/services/publish-service';
import { getVolumeDisplayTitle } from 'src/utils/novel-utils';
import { formatFileSize } from 'src/utils/format';

const props = defineProps<{
  visible: boolean;
  book: Novel;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
}>();

const { t } = useI18n();

const loadingStatus = ref(false);
const submitting = ref(false);
const errorMessage = ref('');
const activeTab = ref<'form' | 'preview'>('form');
const status = ref<PublishStatusResponse | null>(null);
const publishResult = ref<PublishNovelResponse | null>(null);

const title = ref('');
const originalTitle = ref('');
const slug = ref('');
const slugTouched = ref(false);
const author = ref('');
const translator = ref('Salted Fish Stories');
const originalLang = ref<PublishOriginalLang>('zh');
const releaseStatus = ref<PublishNovelStatus>('ongoing');
const genresText = ref('');
const tagsText = ref('');
const description = ref('');
const featured = ref(false);
const includeBilingualZh = ref(false);

const coverPayload = ref<(PublishCoverPayload & { byteLength: number }) | null>(null);
const coverCrossOriginSkipped = ref(false);

const preparedChapters = ref<PreparedChapterPublishItem[]>([]);
const selectedChapterIds = ref<string[]>([]);

const originalLangOptions = [
  { label: 'Chinese (zh)', value: 'zh' as const },
  { label: 'Japanese (ja)', value: 'ja' as const },
  { label: 'Korean (ko)', value: 'ko' as const },
  { label: 'English (en)', value: 'en' as const },
  { label: 'Other', value: 'other' as const },
];

const statusOptions = computed(() => [
  { label: t('authUi.publish.statusOngoing'), value: 'ongoing' as const },
  { label: t('authUi.publish.statusCompleted'), value: 'completed' as const },
]);

const publishedChapterIds = computed(() => status.value?.record?.publishedChapterIds ?? []);
const previousPrUrl = computed(() => status.value?.record?.lastPrUrl ?? '');

const parseCommaList = (raw: string, max: number): string[] =>
  raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, max);

const firstSelectedChapter = computed(
  () => preparedChapters.value.find((ch) => selectedChapterIds.value.includes(ch.id)) ?? null,
);

const buildPublishMeta = () => ({
  title: title.value.trim(),
  ...(originalTitle.value.trim() ? { originalTitle: originalTitle.value.trim() } : {}),
  slug: slug.value.trim(),
  author: author.value.trim(),
  translator: translator.value.trim() || 'Salted Fish Stories',
  originalLang: originalLang.value,
  status: releaseStatus.value,
  genres: parseCommaList(genresText.value, 8),
  tags: parseCommaList(tagsText.value, 12),
  description: description.value.trim(),
  featured: featured.value,
});

const indexPreview = computed(() =>
  buildIndexPreviewMarkdown({
    ...buildPublishMeta(),
    coverMime: coverPayload.value?.mimeType ?? null,
  }),
);

const coverSummaryText = computed(() =>
  coverPayload.value
    ? t('authUi.publish.coverReady', {
        size: formatFileSize(coverPayload.value.byteLength, 1),
        mime: coverPayload.value.mimeType,
      })
    : '',
);

const submitDisabled = computed(
  () =>
    submitting.value ||
    loadingStatus.value ||
    status.value?.configured === false ||
    selectedChapterIds.value.length === 0,
);

const selectAllTranslated = () => {
  selectedChapterIds.value = preparedChapters.value
    .filter((ch) => ch.completenessPercent >= 100 && ch.translatedMarkdown.trim().length > 0)
    .map((ch) => ch.id);
};

const selectNewlyTranslated = () => {
  const already = new Set(publishedChapterIds.value);
  selectedChapterIds.value = preparedChapters.value
    .filter(
      (ch) =>
        !already.has(ch.id) &&
        ch.completenessPercent >= 100 &&
        ch.translatedMarkdown.trim().length > 0,
    )
    .map((ch) => ch.id);
};

const selectAllWithTranslation = () => {
  selectedChapterIds.value = preparedChapters.value
    .filter((ch) => ch.translatedMarkdown.trim().length > 0)
    .map((ch) => ch.id);
};

const toggleChapter = (id: string) => {
  if (selectedChapterIds.value.includes(id)) {
    selectedChapterIds.value = selectedChapterIds.value.filter((item) => item !== id);
  } else {
    selectedChapterIds.value = [...selectedChapterIds.value, id];
  }
};

const clearCover = () => {
  coverPayload.value = null;
  coverCrossOriginSkipped.value = false;
};

const handleCoverFileChange = async (event: Event) => {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  const dataUrl = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
  if (!dataUrl) return;
  coverPayload.value = await compressCoverToWebP(dataUrl);
  coverCrossOriginSkipped.value = false;
  if (input) input.value = '';
};

const prepareBookChapters = async (book: Novel): Promise<PreparedChapterPublishItem[]> => {
  const flat: Array<{ chapter: Chapter; volumeTitle: string }> = [];
  for (const volume of book.volumes ?? []) {
    const volumeTitle = getVolumeDisplayTitle(volume, book);
    for (const chapter of volume.chapters ?? []) {
      flat.push({ chapter, volumeTitle });
    }
  }
  const missingIds = flat
    .filter((entry) => !entry.chapter.content?.length)
    .map((entry) => entry.chapter.id);
  const loadedMap =
    missingIds.length > 0
      ? await ChapterContentService.loadChapterContentsBatch(missingIds)
      : new Map();

  return flat.map((entry, idx) =>
    buildChapterPublishPayload(
      entry.chapter,
      idx + 1,
      book,
      entry.volumeTitle,
      entry.chapter.content?.length ? entry.chapter.content : loadedMap.get(entry.chapter.id),
    ),
  );
};

const initializeDialog = async () => {
  loadingStatus.value = true;
  errorMessage.value = '';
  publishResult.value = null;
  activeTab.value = 'form';
  slugTouched.value = false;
  coverPayload.value = null;
  coverCrossOriginSkipped.value = false;

  const book = props.book;
  title.value = book.title?.trim() || '';
  originalTitle.value = book.title?.trim() || '';
  slug.value = slugifyNovelTitle(title.value);
  author.value = book.author?.trim() || '';
  translator.value = 'Salted Fish Stories';
  description.value = book.description?.trim() || '';
  tagsText.value = (book.tags ?? []).join(', ');
  genresText.value = '';
  featured.value = false;
  includeBilingualZh.value = false;

  try {
    const [statusRes, chapters] = await Promise.all([
      PublishService.getStatus(book.id),
      prepareBookChapters(book),
    ]);
    status.value = statusRes;
    if (statusRes.record?.slug) {
      slug.value = statusRes.record.slug;
      slugTouched.value = true;
    }
    preparedChapters.value = chapters;
    selectAllTranslated();

    if (book.cover?.url) {
      const compressed = await compressCoverToWebP(book.cover.url);
      if (compressed) {
        coverPayload.value = compressed;
      } else {
        coverCrossOriginSkipped.value = true;
      }
    }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    loadingStatus.value = false;
  }
};

watch(title, (nextTitle) => {
  if (!slugTouched.value) {
    slug.value = slugifyNovelTitle(nextTitle);
  }
});

watch(
  () => props.visible,
  (open) => {
    if (open) void initializeDialog();
  },
  { immediate: true },
);

const handleSubmit = async () => {
  errorMessage.value = '';
  const trimmedSlug = slug.value.trim();
  if (!isValidNovelSlug(trimmedSlug)) {
    errorMessage.value = t('authUi.publish.errorInvalidSlug');
    return;
  }
  if (!title.value.trim() || !author.value.trim() || !description.value.trim()) {
    errorMessage.value = t('authUi.publish.errorMissingRequired');
    return;
  }
  const chosen = preparedChapters.value.filter(
    (ch) => selectedChapterIds.value.includes(ch.id) && ch.translatedMarkdown.trim().length > 0,
  );
  if (chosen.length === 0) {
    errorMessage.value = t('authUi.publish.errorNoChapters');
    return;
  }

  submitting.value = true;
  try {
    publishResult.value = await PublishService.publishNovel({
      bookId: props.book.id,
      ...buildPublishMeta(),
      includeBilingualZh: includeBilingualZh.value,
      ...(coverPayload.value
        ? {
            cover: {
              mimeType: coverPayload.value.mimeType,
              base64: coverPayload.value.base64,
            },
          }
        : {}),
      chapters: chosen.map((ch) => ({
        id: ch.id,
        chapterNumber: ch.chapterNumber,
        title: ch.title,
        ...(ch.translatedTitle ? { translatedTitle: ch.translatedTitle } : {}),
        ...(ch.originalTitle ? { originalTitle: ch.originalTitle } : {}),
        ...(ch.volume ? { volume: ch.volume } : {}),
        translatedMarkdown: ch.translatedMarkdown,
        ...(ch.originalMarkdown ? { originalMarkdown: ch.originalMarkdown } : {}),
      })),
    });
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : String(error);
  } finally {
    submitting.value = false;
  }
};
</script>
