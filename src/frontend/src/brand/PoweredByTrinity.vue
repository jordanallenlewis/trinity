<!--
  determinity:brand: the "Powered by Trinity" credit. A text link to the
  upstream project. It shows a logo only when brand.js turns the logo on AND
  names a logo asset; otherwise it is text only.
-->
<template>
  <a
    :href="BRAND.poweredBy.href"
    target="_blank"
    rel="noopener"
    data-testid="powered-by-trinity"
    class="inline-flex items-center gap-1 text-xs text-action-primary-600 dark:text-action-primary-400 hover:underline"
  >
    <img
      v-if="showsLogo"
      :src="BRAND.poweredBy.logo"
      alt=""
      class="h-4 w-4"
    />
    <span>{{ BRAND.poweredBy.text }}</span>
  </a>
</template>

<script setup>
import { BRAND, poweredByShowsLogo } from './brand'

const showsLogo = poweredByShowsLogo(BRAND.poweredBy)
</script>
