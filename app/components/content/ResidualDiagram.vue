<script setup lang="ts">
type Cell = { title: string; note?: string; value?: string; icon?: string; state?: 'good' | 'bad' | 'warn' | 'idle' }
type Edge = { from: number; to: number; label?: string }
type Group = { title: string; nodes: { title: string; count: string; note?: string; icon?: string }[]; edges?: { from: number; to: number; label: string }[] }

const props = defineProps<{
  title?: string
  layers: string
}>()

function parseCell(text: string): Cell {
  const parts = text.split('|')
  const cell: Cell = { title: parts[0]!.trim() }
  if (parts[1]) cell.note = parts[1].trim()
  if (parts[2]) cell.value = parts[2].trim()
  return cell
}

const rows = computed(() => props.layers.split(';').map(layer => layer.trim().split(',').map(parseCell)))
</script>

<template>
  <figure class="stack">
    <figcaption v-if="props.title">{{ props.title }}</figcaption>
    <div class="ladder">
      <div v-for="(row, depth) in rows" :key="depth" class="run">
        <span class="depth" aria-hidden="true">L{{ depth + 1 }}</span>
        <div class="cells">
          <div v-for="cell in row" :key="cell.title" class="box" :class="cell.state">
            <b>{{ cell.title }}</b>
            <small v-if="cell.note">{{ cell.note }}</small>
            <span v-if="cell.value" class="value">{{ cell.value }}</span>
          </div>
        </div>
      </div>
      <div class="rail" :style="{ height: `calc(100% - 2.5rem)` }" aria-hidden="true" />
    </div>
  </figure>
</template>

<style scoped>
.stack {
  margin: 1.5rem 0;
  padding: 1rem;
  background: var(--paper);
  border-radius: 1rem;
  box-shadow: var(--surface-shadow);
  font: 0.95rem/1.45 var(--font-sans);
}
figcaption {
  margin-bottom: 0.75rem;
  font-weight: 700;
  font-size: 0.95rem;
}
.ladder {
  position: relative;
  display: grid;
  gap: 0.75rem;
}
.run {
  display: grid;
  grid-template-columns: 2.4rem 1fr;
  gap: 0.5rem;
  align-items: stretch;
}
.depth {
  align-self: center;
  text-align: center;
  font: 600 0.7rem/1.2 var(--font-mono);
  color: var(--c-muted-fg);
  background: var(--tint);
  border-radius: 0.6rem;
  padding: 0.35rem 0.2rem;
}
.cells {
  display: grid;
  gap: 0.5rem;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr));
}
.box {
  display: grid;
  align-content: start;
  gap: 0.15rem;
  padding: 0.55rem 0.7rem;
  border-radius: 0.875rem;
  background: var(--tint);
  color: var(--c-fg);
}
.box small {
  color: var(--c-muted-fg);
  font-size: 0.78rem;
  line-height: 1.3;
}
.box .value {
  margin-top: 0.15rem;
  font: 600 0.8rem var(--font-mono);
  color: var(--accent);
}
.box.bad { background: color-mix(in oklch, var(--accent) 22%, var(--paper)); }
.box.warn { outline: 1.5px solid var(--accent); outline-offset: -1.5px; }
.rail {
  position: absolute;
  left: 1.2rem;
  top: 1.25rem;
  bottom: 1rem;
  width: 2px;
  background: color-mix(in oklch, var(--c-fg) 22%, var(--paper));
  z-index: -1;
}
@media (max-width: 34rem) {
  .cells {
    grid-template-columns: 1fr;
  }
}
</style>
