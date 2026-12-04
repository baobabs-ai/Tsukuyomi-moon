<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import Button from 'primevue/button';
import type { AdminAuditLogRow } from 'src/services/admin-service';

defineProps<{
  auditLogs: AdminAuditLogRow[];
  runningMaintenance: boolean;
}>();

const emit = defineEmits<{
  runMaintenance: [];
}>();

const { t, locale } = useI18n();

const formatTime = (ts: number): string => new Date(ts).toLocaleString(locale.value);
const formatAdmin = (log: AdminAuditLogRow): string => log.adminEmail ?? log.adminUserId;
const formatTarget = (log: AdminAuditLogRow): string => log.targetUserId ?? '—';
</script>

<template>
  <section class="rounded-xl border border-white/10 bg-white/[0.03] p-4 sm:p-5 space-y-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-base font-semibold text-moon m-0">
          {{ t('authUi.admin.maintenanceTitle') }}
        </h2>
        <p class="text-xs text-moon/60 mt-1 mb-0">
          {{ t('authUi.admin.maintenanceDescription') }}
        </p>
      </div>
      <Button
        :label="t('authUi.admin.runMaintenance')"
        icon="pi pi-bolt"
        size="small"
        :loading="runningMaintenance"
        @click="emit('runMaintenance')"
      />
    </div>

    <div class="space-y-2">
      <h3 class="text-xs font-semibold uppercase tracking-wide text-moon/60 m-0">
        {{ t('authUi.admin.auditTitle') }}
      </h3>
      <div v-if="auditLogs.length === 0" class="text-xs text-moon/50 py-3">
        {{ t('authUi.admin.auditEmpty') }}
      </div>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-left border-collapse text-xs">
          <thead>
            <tr class="border-b border-white/10 text-moon/60">
              <th class="py-1.5 pr-3 font-medium">{{ t('authUi.admin.auditColTime') }}</th>
              <th class="py-1.5 px-3 font-medium">{{ t('authUi.admin.auditColAdmin') }}</th>
              <th class="py-1.5 px-3 font-medium">{{ t('authUi.admin.auditColAction') }}</th>
              <th class="py-1.5 px-3 font-medium">{{ t('authUi.admin.auditColTarget') }}</th>
              <th class="py-1.5 pl-3 font-medium">{{ t('authUi.admin.auditColDetails') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="log in auditLogs"
              :key="log.id"
              class="border-b border-white/[0.06] text-moon/80"
            >
              <td class="py-2 pr-3 tabular-nums whitespace-nowrap">
                {{ formatTime(log.createdAt) }}
              </td>
              <td class="py-2 px-3">{{ formatAdmin(log) }}</td>
              <td class="py-2 px-3 font-mono">{{ log.action }}</td>
              <td class="py-2 px-3 font-mono text-moon/60">{{ formatTarget(log) }}</td>
              <td class="py-2 pl-3 font-mono text-[11px] text-moon/65">
                {{ JSON.stringify(log.details) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>
