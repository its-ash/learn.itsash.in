<script setup lang="ts">
const score = ref(1)
const mask = ref(true)
const weights = computed(() => {
  const scores = [0,score.value,mask.value ? -Infinity : 2]
  const exp = scores.map(s => Math.exp(s - Math.max(...scores)))
  const sum = exp.reduce((a,b) => a+b)
  return exp.map(n => n/sum)
})
const values = [2,8,20]
const mix = computed(() => weights.value.reduce((total,w,i) => total+w*values[i]!,0))
</script>
<template>
  <section class="attention" aria-label="Attention experiment">
    <strong>What can the second token read?</strong>
    <label>Score for “is” · {{ score }}<input type="range" min="-3" max="3" step=".5" v-model.number="score"></label>
    <button :aria-pressed="mask" @click="mask = !mask">Causal mask · {{ mask ? 'On' : 'Off' }}</button>
    <div v-for="(word,i) in ['Rain','is','falling']" :key="word" class="weight">
      <b>{{ word }}</b><span><i :style="{width: weights[i]! * 100 + '%'}"/></span>
      {{ (weights[i]! * 100).toFixed(1) }}% × {{ values[i] }}
    </div>
    <output>Weighted sum · {{ mix.toFixed(2) }}</output>
    <small>These are illustrative scalar values. The scores for “Rain” and “falling” are 0 and 2. {{ mask ? 'The future token is excluded before normalization.' : 'The future token now leaks into the prediction. Compare the weights of both earlier tokens.' }}</small>
  </section>
</template>
<style scoped>
.attention { margin-block: 1.5rem; padding: 1rem; background: var(--paper); border-radius: 1rem; font: .95rem/1.5 var(--font-sans); font-variant-numeric: tabular-nums }
label,small,output { display: block; margin-top: .75rem }
.attention input { accent-color: var(--accent); padding: 0; box-shadow: none; display: block }
button { padding: .5rem 1rem; min-height: 44px; background: var(--tint); border-radius: .75rem }
button[aria-pressed=true], i { background: var(--accent); color: var(--paper) }
.weight { display: grid; grid-template-columns: 3.5rem 1fr 6.5rem; gap: .5rem; align-items: center; margin-top: .75rem; font-size: .85rem }
span,i { display: block; height: .75rem; border-radius: 1rem }
span { background: var(--tint) }
output { color: var(--accent); font-weight: 650 }
</style>
