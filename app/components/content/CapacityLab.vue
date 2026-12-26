<script setup lang="ts">
const demand = ref(1000)
const rate = ref(250)
const hosts = ref(5)
const deficit = computed(() => Math.max(0, demand.value - rate.value * (hosts.value - 1)))
</script>
<template>
  <section aria-label="Capacity lab" class="lab">
    <label>Peak requests per second · {{ demand }}<input v-model.number="demand" type="range" min="0" max="5000" step="50"></label>
    <label>Sustainable requests per host per second · {{ rate }}<input v-model.number="rate" type="range" min="50" max="1000" step="50"></label>
    <label>Hosts before failure · {{ hosts }}<input v-model.number="hosts" type="range" min="1" max="24"></label>
    <output>After one host fails, {{ (hosts - 1) * rate }} requests/s remain available. {{ deficit ? (deficit * 60).toLocaleString('en-US') + ' requests accumulate in one minute.' : 'No backlog grows at this steady rate.' }}
      Minimum hosts including one spare · {{ Math.ceil(demand / rate) + 1 }}
    </output>
  </section>
</template>
<style scoped>
.lab { background: var(--paper); border-radius: 1rem; padding: 1rem; display: grid; gap: .75rem; font: 1rem/1.5 var(--font-sans); font-variant-numeric: tabular-nums }
.lab input { display: block; accent-color: var(--accent); padding: 0; box-shadow: none; cursor: pointer }
output { color: var(--accent) }
</style>
