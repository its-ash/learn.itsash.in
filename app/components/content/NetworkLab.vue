<script setup lang="ts">
const writes = ref(0)
const copied = ref(0)
const requests = ref(0)
const selected = ref('proxy')
const action = ref('Write')
const target = ref('A')
const api = computed(() => requests.value % 2 ? 'api1' : 'api2')
const pending = computed(() => writes.value - copied.value)
const result = ref('Write two orders to see both shards. Read its replica before and after copying the log.')
function count(total: number, shard: string) {
  return shard === 'A' ? Math.ceil(total / 2) : Math.floor(total / 2)
}
function quantity(value: number, unit: string) {
  return value + ' ' + unit + (value === 1 ? '' : 's')
}
function storage(total: number, shard: string) {
  const size = count(total, shard)
  return quantity(size, 'order') + (size ? ' · latest #' + (size * 2 - (shard === 'A' ? 1 : 0)) : '')
}
const rows = computed(() => [
  [{ id: 'client', title: 'Client', icon: 'ph:devices' }],
  [{ id: 'proxy', title: 'NGINX', value: 'Reverse proxy', icon: 'ph:arrows-split' }],
  [1,2].map(i => ({ id: 'api'+i, title: 'API '+i, icon: 'ph:hard-drives', value: quantity(count(requests.value, i === 1 ? 'A' : 'B'), 'request') })),
  [{ id: 'router', title: 'Data router', icon: 'ph:tree-structure' }],
  ...['Primary','Replica'].map(kind => ['A','B'].map(shard => ({
    id: kind+shard, title: kind+' '+shard, icon: 'ph:database',
    value: storage(kind === 'Primary' ? writes.value : copied.value, shard)
  })))
])
const links = computed(() => {
  const sending = requests.value > 0 && action.value !== 'Copy'
  const read = action.value === 'Read'
  return [
    { from:'client', to:'proxy', label:'HTTPS', active:sending },
    ...['api1','api2'].flatMap(id => [
      { from:'proxy', to:id, label:'HTTP', active:sending && api.value === id },
      { from:id, to:'router', label:'Order ID', active:sending && api.value === id }
    ]),
    ...(read ? [{ from:'router', to:'Replica'+target.value, label:'Read', active:true, bypass:true }] : []),
    ...['A','B'].flatMap(shard => [
      { from:'router', to:'Primary'+shard, label:shard === 'A' ? 'Odd IDs' : 'Even IDs', active:sending && !read && target.value === shard },
      { from:'Primary'+shard, to:'Replica'+shard, label:'Copy log', copy:true, active:action.value === 'Copy' && target.value === shard }
    ])
  ]
})
const details: Record<string,string> = {
  client:'The browser sends one request. The reply travels back through the selected API and NGINX.',
  proxy:'NGINX terminates HTTPS and forwards each request to one API in round-robin order. It does not copy database rows.',
  router:'The application routes odd order IDs to shard A and even IDs to B. A replica read goes directly to the selected copy.',
  api1:'API 1 validates the request and calls the data router. It keeps no local order history.',
  api2:'API 2 runs the same code as API 1. Either server can handle the next request.'
}
const explanation = computed(() => details[selected.value] || (selected.value.startsWith('Primary')
  ? 'A primary commits its own orders and records changes in a log. The client can receive success before the copy arrives.'
  : 'This replica replays its primary’s log. It can serve stale data until pending changes arrive. It is not an independent backup.'))
function write() {
  requests.value++
  writes.value++
  target.value = writes.value % 2 ? 'A' : 'B'
  action.value = 'Write'
  selected.value = 'Primary'+target.value
  result.value = 'Order '+writes.value+' committed on primary '+target.value+' through '+(api.value === 'api1' ? 'API 1' : 'API 2')+'. The replica has not applied it yet.'
}
function copy() {
  copied.value++
  target.value = copied.value % 2 ? 'A' : 'B'
  selected.value = 'Replica'+target.value
  action.value = 'Copy'
  result.value = 'Applied order '+copied.value+' on replica '+target.value+'. '+pending.value+' pending.'
}
function readLatest() {
  requests.value++
  target.value = writes.value % 2 ? 'A' : 'B'
  selected.value = 'Replica'+target.value
  action.value = 'Read'
  result.value = 'Replica '+target.value+(pending.value ? ' cannot see order '+writes.value+' yet. Read the primary for immediate confirmation.' : ' returned order '+writes.value+'. The latest write is visible.')
}
function reset() {
  writes.value = copied.value = requests.value = 0
  selected.value = 'proxy'
  action.value = 'Write'
  result.value = 'Start with a write. Odd order IDs go to A and even IDs go to B.'
}
</script>

<template>
  <section class="network" aria-label="Interactive order network">
    <div class="bar"><strong>Order network</strong><button @click="reset">Reset</button></div>
    <div class="actions">
      <button @click="write">Write order</button>
      <button :disabled="!pending" @click="copy">Copy ({{ pending }})</button>
      <button :disabled="!writes" @click="readLatest">Read replica</button>
    </div>
    <output>{{ result }}</output>
    <FlowMap :rows="rows" :links="links" :selected="selected" @inspect="selected = $event" />
    <div class="note">{{ explanation }}</div>
  </section>
</template>
<style scoped>
.network { font: .95rem/1.5 var(--font-sans); background: var(--paper); padding: 1rem; margin: 1.5rem auto; border-radius: 1.25rem; font-variant-numeric: tabular-nums }
.bar,.actions { display: flex; align-items: center; justify-content: space-between; gap: .5rem }
.bar strong { font-size: 1.15rem }
button { min-height: 44px; color: var(--accent); font-weight: 600; font-size: .875rem }
.actions { margin-block: .75rem }
.actions button { flex: 1; background: var(--tint); border-radius: .75rem; padding: .5rem }
.actions button:first-child, .actions button:hover:enabled { background: var(--accent); color: var(--paper) }
output,.note { display: block; font-size: .9rem; color: var(--c-muted-fg) }
</style>
