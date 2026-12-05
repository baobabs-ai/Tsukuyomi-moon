<template>
  <component :is="variantComponent" />
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useDeviceVariant } from 'src/composables/useDeviceVariant';
import { provideBillingPage } from 'src/composables/billing/useBillingPage';
import BillingDesktop from './billing/BillingDesktop.vue';
import BillingTablet from './billing/BillingTablet.vue';
import BillingMobile from './billing/BillingMobile.vue';

provideBillingPage();
const { variant } = useDeviceVariant();
const variantComponent = computed(() => {
  switch (variant.value) {
    case 'mobile':
      return BillingMobile;
    case 'tablet':
      return BillingTablet;
    default:
      return BillingDesktop;
  }
});
</script>
