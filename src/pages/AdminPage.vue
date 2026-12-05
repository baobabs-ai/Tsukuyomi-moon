<template>
  <component :is="variantComponent" />

  <AdminEditUserDialog
    v-model:visible="ctx.editVisible.value"
    :user="ctx.editingUser.value"
    :saving="ctx.savingUser.value"
    @save="ctx.handleSaveUser"
  />
  <ConfirmDialog group="admin" />
</template>

<script setup lang="ts">
import { computed } from 'vue';
import ConfirmDialog from 'primevue/confirmdialog';
import { useDeviceVariant } from 'src/composables/useDeviceVariant';
import { provideAdminPage } from 'src/composables/admin/useAdminPage';
import AdminEditUserDialog from 'src/components/admin/AdminEditUserDialog.vue';
import AdminDesktop from './admin/AdminDesktop.vue';
import AdminTablet from './admin/AdminTablet.vue';
import AdminMobile from './admin/AdminMobile.vue';

const ctx = provideAdminPage();
const { variant } = useDeviceVariant();

const variantComponent = computed(() => {
  switch (variant.value) {
    case 'mobile':
      return AdminMobile;
    case 'tablet':
      return AdminTablet;
    case 'desktop':
    default:
      return AdminDesktop;
  }
});
</script>
