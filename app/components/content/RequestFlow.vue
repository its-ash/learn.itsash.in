<script setup lang="ts">
const props = defineProps<{
  steps: string
  actions: string
  notes: string
  fork?: string | number
  branch?: string
  reason?: string
}>()
const selected = ref('0')
const actions = computed(() => props.actions.split(','))
const nodes = computed(() => {
  const notes = props.notes.split('|')
  return props.steps.split('/').map((title,i) => ({
    id: String(i), title, note: notes[i],
    icon: /data|log|store|cache|inbox|journal|replica|shard|index|queue/i.test(title) ? 'ph:database'
      : /client|visitor|browser|viewer|device|reader/i.test(title) ? 'ph:devices'
      : i === Number(props.fork)-1 ? 'ph:arrows-split' : 'ph:cube'
  }))
})
const rows = computed(() => nodes.value.map((node,i) => i === Number(props.fork) && props.branch
  ? [node,{ id:'branch', title:props.branch, icon:'ph:git-branch', note:props.reason }] : [node]))
const guide = computed(() => [...nodes.value, ...rows.value.flat().filter(node => node.id === 'branch')])
const position = computed(() => guide.value.findIndex(node => node.id === selected.value))
function move(delta: number) {
  const next = guide.value[position.value + delta]
  selected.value = next?.id ?? '0'
}
const links = computed(() => {
  const edges = nodes.value.slice(1).map((node,i) => ({
    from:String(i), to:node.id, label:actions.value[i]!
  }))
  if (props.branch) {
    edges.push({ from:String(Number(props.fork)-1), to:'branch', label:actions.value[3]! })
    if (actions.value[4]) edges.push({ from:'branch', to:'3', label:actions.value[4] })
  }
  return edges.map(edge => ({ ...edge, active: edge.to === selected.value || edge.from === selected.value }))
})
</script>

<template>
  <figure class="flow">
    <figcaption>{{ branch ? 'Trace the system' : 'Trace the model' }} <small>Step {{ position + 1 }} of {{ guide.length }}</small></figcaption>
    <div class="walk">
      <FlowMap :rows="rows" :links="links" :selected="selected" @inspect="selected = $event" />
      <div class="story">
        <div class="notes" aria-live="polite">
          <button v-for="node in guide" :key="node.id" class="note" :aria-pressed="selected === node.id" @click="selected = node.id">
            <b>{{ node.id === 'branch' ? '↳' : Number(node.id) + 1 }} · {{ node.title }}</b>
            {{ node.note }}
          </button>
        </div>
        <div class="controls">
          <button :disabled="position === 0" @click="move(-1)">Back</button>
          <button @click="move(1)">{{ position === guide.length - 1 ? 'Start over' : 'Next step' }}</button>
        </div>
      </div>
    </div>
  </figure>
</template>
<style scoped>
.flow { container-type: inline-size; margin-block: 1.5rem; padding: 1rem; border-radius: 1rem; background: var(--paper); font: .95rem/1.45 var(--font-sans) }
figcaption, .controls { display: flex; justify-content: space-between; align-items: center; gap: .5rem; flex-wrap: wrap; font-weight: 650 }
figcaption { padding-bottom: .75rem }
small { color: var(--c-muted-fg); font-variant-numeric: tabular-nums }
.walk { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1.12fr); gap: 1rem; align-items: center }
.note { display: block; text-align: left; padding: .65rem .75rem; width: 100%; border-radius: .875rem; color: var(--c-muted-fg) }
.note b { display: block; color: var(--accent); margin-bottom: .2rem }
.note:hover, .note[aria-pressed=true], .controls button { background: var(--tint); color: var(--c-fg) }
.controls { margin-top: .75rem }
.controls button { flex: 1; border-radius: .75rem; min-height: 44px }
.controls button:last-child { background: var(--accent); color: var(--paper) }
.flow .walk :deep(.graph) { gap: 2.75rem }
.flow .walk :deep(.lane button) { flex-direction: column; gap: .25rem; font-size: .83rem }
@container (max-width: 40rem) {
  .walk { grid-template-columns: minmax(0,1fr); gap: .25rem }
  .note[aria-pressed=false] { display: none }
  .flow .walk :deep(.graph) { padding-block: .25rem .75rem; gap: 2.5rem }
  .flow .walk :deep(.lane button) { min-height: 44px; width: min(50%, 13rem) }
  .flow .walk :deep(.lane button > :first-child) { display: none }
}
</style>
