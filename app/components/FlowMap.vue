<script setup lang="ts">
type Node = { id: string; title: string; value?: string; icon?: string }
type Link = { from: string; to: string; label: string; copy?: boolean; bypass?: boolean; active?: boolean }
const props = defineProps<{ rows: Node[][]; links: Link[]; selected?: string }>()
const emit = defineEmits<{ inspect: [id: string] }>()
const graph = ref<HTMLElement>()
const marker = 'arrow-' + useId().replace(/[^a-z0-9-]/gi, '')
const boxes = shallowRef<Record<string, { x: number; top: number; bottom: number }>>({})
let observer: ResizeObserver | undefined
function measure() {
  const root = graph.value
  if (!root) return
  const base = root.getBoundingClientRect()
  boxes.value = Object.fromEntries(Array.from(root.querySelectorAll<HTMLElement>('[data-node]'), el => {
    const r = el.getBoundingClientRect()
    return [el.dataset.node, { x: r.left + r.width / 2 - base.left, top: r.top - base.top, bottom: r.bottom - base.top }]
  }))
}
onMounted(() => {
  observer = new ResizeObserver(measure)
  observer.observe(graph.value!)
  graph.value!.querySelectorAll('[data-node]').forEach(el => observer!.observe(el))
  measure()
})
onUnmounted(() => observer?.disconnect())
const names = computed(() => Object.fromEntries(props.rows.flat().map(n => [n.id, n.title])))
const paths = computed(() => props.links.flatMap(link => {
  const a = boxes.value[link.from]
  const b = boxes.value[link.to]
  if (!a || !b) return []
  if (link.bypass) {
    const x = b.x < a.x ? 5 : (graph.value?.clientWidth ?? 0) - 5
    const y = (a.bottom + b.top) / 2
    return [{ ...link, d: 'M'+a.x+' '+a.bottom+' C'+a.x+' '+(a.bottom+18)+' '+x+' '+(a.bottom+8)+' '+x+' '+(a.bottom+44)+' V'+(b.top-42)+' C'+x+' '+(b.top-12)+' '+b.x+' '+(b.top-18)+' '+b.x+' '+(b.top-3), x, y }]
  }
  const mid = (a.bottom + b.top) / 2
  return [{ ...link, d: 'M' + a.x + ' ' + a.bottom + ' C' + a.x + ' ' + mid + ' ' + b.x + ' ' + mid + ' ' + b.x + ' ' + (b.top - 3),
    x: (a.x + b.x) / 2, y: mid }]
}))
</script>
<template>
  <div ref="graph" class="graph">
    <svg aria-hidden="true" width="100%" height="100%">
      <defs>
        <marker v-for="tone in ['hot','cold']" :id="marker + tone" :key="tone" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
          <path d="M0 0L8 4L0 8Z" :fill="tone === 'hot' ? 'var(--accent)' : 'var(--c-muted-fg)'"/>
        </marker>
      </defs>
      <path v-for="edge in paths" :key="edge.from + edge.to" :d="edge.d" fill="none"
        :stroke="edge.active ? 'var(--accent)' : 'var(--c-muted-fg)'" :stroke-width="edge.active ? 2.5 : 1.5"
        :stroke-dasharray="edge.copy ? '5 4' : undefined" :marker-end="'url(#' + marker + (edge.active ? 'hot' : 'cold') + ')'"/>
      <template v-for="edge in paths" :key="'pulse'+edge.from+edge.to">
        <circle v-if="edge.active" r="3" fill="var(--accent)" class="packet">
          <animateMotion :path="edge.d" dur="1.6s" repeatCount="2" fill="freeze" />
        </circle>
      </template>
    </svg>
    <span v-for="edge in paths" :key="edge.from + edge.to" class="edge" :class="{ hot: edge.active, bypass: edge.bypass }" :style="{ left: edge.x+'px', top: edge.y+'px' }">
      <span class="sr-only">{{ names[edge.from] }} to {{ names[edge.to] }} · </span>{{ edge.label }}
    </span>
    <div v-for="row in rows" :key="row[0]?.id" class="lane">
      <button v-for="node in row" :key="node.id" type="button" :data-node="node.id" :aria-pressed="node.id === selected"
        :class="{ lit: links.some(l => l.active && (l.to === node.id || l.from === node.id)) }" @click="emit('inspect',node.id)">
        <Icon :name="node.icon || 'ph:cube'" size="21" />
        <span>{{ node.title }}<small v-if="node.value">{{ node.value }}</small></span>
      </button>
    </div>
  </div>
</template>
<style scoped>
.graph { position: relative; display: grid; gap: 3.25rem; padding: 1rem .5rem; isolation: isolate; background: radial-gradient(circle, color-mix(in oklch,var(--c-fg) 12%,transparent) 1px,transparent 1px) center / 16px 16px; font: 600 .9rem/1.3 var(--font-sans) }
svg { position: absolute; inset: 0; pointer-events: none; z-index: -1 }
.lane { display: flex; justify-content: space-around; gap: .5rem }
.lane button { display: flex; justify-content: center; align-items: center; gap: .5rem; width: min(48%,15rem); min-height: 3.25rem; background: var(--tint); padding: .5rem; border-radius: .875rem; box-shadow: var(--surface-shadow); overflow-wrap: anywhere }
.lane button.lit { background: color-mix(in oklch,var(--accent) 26%,var(--paper)) }
.lane button:hover, .lane button[aria-pressed=true] { background: var(--accent); color: var(--paper) }
.lane button > :first-child { flex: none }
small { display: block; font-size: .8rem; font-weight: 450 }
.edge { position: absolute; transform: translate(-50%,-50%); font: 500 .75rem/1.3 var(--font-sans); white-space: nowrap; color: var(--c-muted-fg); background: var(--paper); padding: .125rem .375rem; border-radius: .5rem }
.bypass { writing-mode: vertical-rl; padding: .125rem; background: var(--c-bg) }
.hot { color: var(--accent); font-weight: 750 }
@media (prefers-reduced-motion: reduce) { .packet { display: none } }
@media(max-width: 34rem) { .lane button { flex-direction: column; font-size: .82rem; gap: .25rem } .edge { font-size: .7rem } }
</style>
