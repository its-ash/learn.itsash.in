<script setup lang="ts">
type Bar = { label: string; pct: number; value?: string; note?: string; tone?: 'hot' | 'cold' }

const props = defineProps<{
  title?: string
  bars: string
  max?: string | number
}>()

const rows = computed(() => props.bars
  .split('|')
  .map(entry => {
    const [label, pct, ...rest] = entry.split(',')
    const bar: Bar = { label: label!.trim(), pct: Math.max(0, Math.min(100, Number(pct) || 0)) }
    if (rest[0]) bar.value = rest[0]!.trim()
    if (rest[1]) bar.note = rest[1]!.trim()
    if (bar.pct >= 60) bar.tone = 'hot'
    return bar
  }))
const headroom = computed(() => Math.max(0, 100 - Math.max(...rows.value.map(b => b.pct), 0)))
</script>

<template>
  <figure class="scale">
    <figcaption v-if="title">{{ title }}</figcaption>
    <div class="bars">
      <div v-for="bar in rows" :key="bar.label" class="bar">
        <span class="name">{{ bar.label }}</span>
        <span class="track">
          <i :style="{ width: bar.pct + '%' }" :class="bar.tone" />
          <em v-if="bar.note" :style="{ left: Math.max(0, bar.pct - 2) + '%' }" class="mark" :title="bar.note" />
        </span>
        <span class="amount">
          {{ bar.pct }}%<small v-if="bar.value"> · {{ bar.value }}</small>
        </span>
      </div>
    </div>
    <p v-if="headroom" class="spare">Free room before the ceiling trips: <b>{{ headroom }}%</b></p>
  </figure>
</template>

<style scoped>
.scale {
  margin: 1.5rem 0;
  padding: 1rem;
  background: var(--paper);
  border-radius: 1rem;
  box-shadow: var(--surface-shadow);
  font: 0.95rem/1.45 var(--font-sans);
  font-variant-numeric: tabular-nums;
}
figcaption {
  margin-bottom: 0.75rem;
  font-weight: 700;
}
.bars {
  display: grid;
  gap: 0.55rem;
}
.bar {
  display: grid;
  grid-template-columns: minmax(5.5rem, 10.5rem) 1fr minmax(6.5rem, auto);
  gap: 0.6rem;
  align-items: center;
}
.track {
  position: relative;
  display: block;
  height: 0.95rem;
  border-radius: 999px;
  background: var(--tint);
  overflow: hidden;
}
.track i {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: color-mix(in oklch, oklch(72% 0.17 155) 42%, var(--paper));
}
.track i.hot {
  background: var(--accent);
}
.mark {
  position: absolute;
  top: 0;
  height: 100%;
  width: 2px;
  background: var(--c-fg);
}
.name {
  font: 600 0.85rem/1.3 var(--font-sans);
}
.amount {
  font: 600 0.78rem/1.3 var(--font-mono);
  color: var(--c-muted-fg);
  text-align: right;
}
.amount small {
  opacity: 0.8;
}
.spare {
  margin-top: 0.75rem;
  color: var(--c-muted-fg);
  font-size: 0.85rem;
}
.spare b {
  color: var(--accent);
}
@media (max-width: 30rem) {
  .bar { grid-template-columns: 5.5rem 1fr 5rem }
  .amount small { display: none }
}
</style>
