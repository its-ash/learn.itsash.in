<script setup lang="ts">
const width = ref(128)
const depth = ref(4)
const context = ref(256)
const layers = computed(() => depth.value * 12 * width.value ** 2)
const embedding = computed(() => 4096 * width.value)
const format = (n: number) => n.toLocaleString('en-US')
const stages = computed(() => [
  ['Token IDs', '1 × ' + context.value],
  ['Embedding', context.value + ' × ' + width.value],
  ['Causal blocks × ' + depth.value, '4 heads × ' + width.value / 4],
  ['Last row → logits', '4,096 scores']
])
</script>
<template>
  <section aria-label="Decoder designer" class="designer">
    <strong>Build a small decoder</strong>
    <div class="layout">
      <div class="stack">
        <div v-for="stage in stages" :key="stage[0]">
          <b>{{ stage[0] }}</b>{{ stage[1] }}
        </div>
      </div>
      <div>
        <label>Width · {{ width }}<input v-model.number="width" type="range" min="64" max="512" step="64"></label>
        <label>Blocks · {{ depth }}<input v-model.number="depth" type="range" min="1" max="12"></label>
        <label>Context · {{ context }} tokens<input v-model.number="context" type="range" min="128" max="2048" step="128"></label>
        <output>{{ format(embedding) }} embedding + {{ format(layers) }} block weights
          <b>{{ format(embedding + layers) }} weights</b>
          {{ format(2 * depth * context * width * 2 / 1024) }} KiB of KV cache
        </output>
      </div>
    </div>
    <details>
      <summary>Inside one decoder block</summary>
      <div class="block-map">
        <div>Input · {{ context }} rows × {{ width }} features</div>
        <div v-for="stage in ['Attention', 'Feed-forward']" :key="stage" class="split">
          <div class="transform">
            <small>↓ Normalize</small>
            <template v-if="stage === 'Attention'">
              <b>Causal self-attention</b>
              <div class="heads"><span v-for="head in 4" :key="head">H{{ head }}<br>{{ width / 4 }}</span></div>
              <small>Join heads and project to {{ width }}</small>
            </template>
            <template v-else>
              <b>Feed-forward</b>
              <span>{{ width }} → {{ width * 4 }} → {{ width }}</span>
              <small>Transform each token separately</small>
            </template>
          </div>
          <div class="skip">↓<br>Keep input<br>unchanged<br>↓</div>
          <b class="merge">↘ Add both paths ↙</b>
        </div>
        <div>Output · {{ context }} rows × {{ width }} features</div>
      </div>
      The first addition feeds both paths of the second stage. Each update must return to width {{ width }} so matching features can be added. If both updates are zero, the entire block passes the input through unchanged.
    </details>
    <small>One sequence, 4,096 tokens in the vocabulary and shared input and output weights. Each block has four attention projections and two dense projections through a 4× wider hidden layer. Counts exclude biases, norms and position parameters. The cache holds a 16-bit key and value per feature, token and block.</small>
  </section>
</template>
<style scoped>
.designer { padding: 1rem; margin-block: 1.5rem; background: var(--paper); border-radius: 1rem; font: 1rem/1.45 var(--font-sans); font-variant-numeric: tabular-nums }
.layout { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,17rem),1fr)); gap: 1rem; margin-block: 1rem; align-items: center }
.stack { text-align: center }
.stack div { background: var(--tint); padding: .65rem; border-radius: .875rem; position: relative }
.stack div + div { margin-top: 1.75rem }
.stack div + div::before { content: '↓'; position: absolute; top: -1.65rem; left: 48% }
b,output,small { display: block }
b { color: var(--accent) }
small { color: var(--c-muted-fg) }
.designer input { display: block; padding: 0; box-shadow: none; accent-color: var(--accent); cursor: pointer }
details { margin-bottom: 1rem }
summary { font-weight: 600 }
.block-map { margin-block: .75rem; text-align: center; font-size: .9rem }
.split { display: grid; grid-template-columns: 2fr 1fr; align-items: center; gap: .5rem; margin-block: .5rem }
.transform, .skip { background: var(--tint); border-radius: .75rem; padding: .75rem .25rem }
.heads { display: flex; justify-content: space-evenly; gap: .25rem; margin-block: .5rem; font-size: .8rem }
.heads span { padding: .25rem; border-radius: .5rem; background: var(--paper) }
.merge { grid-column: 1 / -1 }
</style>
