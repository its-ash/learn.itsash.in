<script setup lang="ts">
type Row = { label: string; cells: { state?: 'good' | 'bad' | 'warn' | 'idle'; note?: string }[] }

const props = defineProps<{
  title?: string
  columns: string
  rows: string
}>()

const labels = computed(() => props.columns.split(',').map(s => s.trim()))
const grid = computed(() => props.rows.split('|').map(entry => {
  const [label, ...states] = entry.split(',')
  return { label: label!.trim(), cells: states.map(s => {
    const parts = s.trim().split(';')
    const cell: { state?: string; note?: string } = {}
    const state = parts[0]?.trim()
    const allowed = ['good', 'bad', 'warn', 'idle']
    if (state && allowed.includes(state)) cell.state = state
    else if (state) cell.note = state
    if (parts[1]) cell.note = parts[1]!.trim()
    return cell
  }) }
}))
</script>

<template>
  <figure class="matrix">
    <figcaption v-if="title">{{ title }}</figcaption>
    <div class="grid" role="table">
      <div class="head">
        <span class="corner" />
        <span v-for="label in labels" :key="label" class="col">{{ label }}</span>
      </div>
      <div v-for="row in grid" :key="row.label" class="row" role="row">
        <span class="label">{{ row.label }}</span>
        <span v-for="(cell, i) in row.cells" :key="i" class="cell" :class="cell.state" role="cell">
          <b>{{ ({ good: 'OK', bad: 'NO', warn: 'CARE', idle: '—' })[cell.state || 'idle'] }}</b>
          <small v-if="cell.note">{{ cell.note }}</small>
        </span>
      </div>
    </div>
  </figure>
</template>

<style scoped>
.matrix {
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
}
.grid {
  overflow-x: auto;
}
.head, .row {
  display: flex;
  gap: 0.4rem;
  align-items: stretch;
}
.head span, .row .cell {
  flex: 1 1 0;
  min-width: 0;
}
.head {
  margin-bottom: 0.25rem;
}
.head span {
  font: 600 0.72rem/1.2 var(--font-mono);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--c-muted-fg);
  padding: 0.25rem 0;
  text-align: center;
}
.corner {
  padding: 0.25rem;
}
.row {
  margin-top: 0.4rem;
}
.label {
  display: flex;
  font: 600 0.82rem/1.25 var(--font-sans);
  padding: 0.35rem 0.25rem 0.35rem 0;
  color: var(--c-fg);
}
.cell {
  display: grid;
  align-content: center;
  justify-items: center;
  gap: 0.15rem;
  padding: 0.45rem 0.3rem;
  border-radius: 0.65rem;
  background: var(--tint);
  text-align: center;
}
.cell b {
  font: 700 0.78rem/1.1 var(--font-mono);
  letter-spacing: 0.04em;
}
.cell small {
  font-size: 0.72rem;
  line-height: 1.25;
  color: var(--c-muted-fg);
}
.cell.good { background: color-mix(in oklch, oklch(72% 0.17 155) 30%, var(--paper)); }
.cell.bad { background: color-mix(in oklch, oklch(60% 0.21 25) 30%, var(--paper)); }
.cell.warn { background: color-mix(in oklch, oklch(80% 0.15 85) 45%, var(--paper)); }
@media (max-width: 34rem) {
  .head span, .cell b { font-size: 0.68rem }
}
</style>
