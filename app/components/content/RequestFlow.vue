<script setup lang="ts">
const props = defineProps<{ actions: string; steps: string; fork: string | number; branch: string; reason: string }>()
const actions = computed(() => props.actions.split(','))
const selected = ref('branch')
const nodes = computed(() => props.steps.split('/').map((title,i) => ({
  id: String(i), title, icon: /data|log|store|cache|inbox|journal|replica|shard|index|queue/i.test(title) ? 'ph:database'
    : /client|visitor|browser|viewer|device|reader/i.test(title) ? 'ph:devices'
    : i === Number(props.fork)-1 ? 'ph:arrows-split' : 'ph:cube'
})))
const rows = computed(() => nodes.value.map((node,i) => i === Number(props.fork)
  ? [node,{ id:'branch', title:props.branch, icon:'ph:git-branch' }] : [node]))
const links = computed(() => [
  ...nodes.value.slice(1).map((node,i) => ({
    from:String(i), to:node.id, label:actions.value[i]!, active:selected.value === node.id || selected.value === String(i)
  })),
  { from:String(Number(props.fork)-1), to:'branch', label:actions.value[3]!, active:selected.value === 'branch' },
  ...(actions.value[4] ? [{ from:'branch', to:'3', label:actions.value[4], active:selected.value === 'branch' || selected.value === '3' }] : [])
])
const caption = computed(() => {
  const i = Number(selected.value)
  const names = nodes.value.map(n => n.title)
  if (selected.value === 'branch') return names[Number(props.fork)-1] + ' → ' + props.branch + ' · ' + props.reason
  return [names[i-1],names[i],names[i+1]].filter(Boolean).join(' → ')
})
</script>

<template>
  <figure class="flow">
    <figcaption>Flow diagram · Select a node</figcaption>
    <FlowMap :rows="rows" :links="links" :selected="selected" @inspect="selected = $event" />
    <output>{{ caption }}</output>
  </figure>
</template>
<style scoped>
.flow { margin-block: 1.5rem; padding: 1rem; border-radius: 1rem; background: var(--paper); font: .95rem/1.5 var(--font-sans) }
figcaption { font-weight: 650 }
output { display: block; color: var(--accent) }
</style>
