<script setup lang="ts">
defineProps<{ steps: string }>()
</script>
<template>
  <figure aria-label="Flow in order" class="flow">
    <template v-for="(step, i) in steps.split('/')" :key="i">
      <span v-if="i" aria-hidden="true">→</span>
      <b>{{ step }}</b>
    </template>
  </figure>
</template>
<style scoped>
.flow { display: flex; align-items: center; gap: .5rem; margin-block: 1.5rem; font: .9rem var(--font-sans); color: var(--accent) }
.flow b { flex: 1; text-align: center; background: var(--tint); padding: 1rem .5rem; border-radius: .75rem }
@media (max-width: 40rem) {
  .flow { flex-direction: column; gap: .25rem }
  .flow b { width: 100%; padding: .5rem }
  .flow span { transform: rotate(90deg) }
}
</style>
