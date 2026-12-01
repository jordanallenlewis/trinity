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
    class="inline-flex items-center gap-1 text-[11px] leading-4 text-[color:var(--dtm-muted)] hover:underline"
  >
    <img
      v-if="showsLogo"
      :src="BRAND.poweredBy.logo"
      alt=""
      class="h-4 w-4"
    />
    <span>{{ lead }}</span> <span class="font-semibold text-[color:var(--dtm-primary)]">{{ name }}</span>
  </a>
</template>

<script setup>
import { BRAND, poweredByShowsLogo } from './brand'

const showsLogo = poweredByShowsLogo(BRAND.poweredBy)

// "Powered by" is muted and the product name is set in the primary colour.
const text = BRAND.poweredBy.text
const split = text.lastIndexOf(' ')
const lead = text.slice(0, split + 1).trimEnd()
const name = text.slice(split + 1)
</script>
