<script setup lang="ts">
import catalog from '../../../generated/catalog.json'

const lessons = catalog.find(course => course.path === '/architecture')?.chapters ?? []
const modes = ['Learn', 'Patterns', 'Case studies', 'Design challenges']
const mode = ref('Learn')
const choices = computed(() => lessons.filter(c => mode.value === 'Patterns'
  ? !['Foundations', 'Case studies', 'Design challenges'].includes(c.section)
  : c.section === mode.value))
</script>

<template>
  <div class="architecture">
    <div role="group" aria-label="Browse architecture" class="modes">
      <button v-for="item in modes" :key="item" :aria-pressed="mode === item" @click="mode = item">{{ item }}</button>
    </div>
    <div v-show="mode === 'Learn'"><slot /></div>
    <div v-if="mode !== 'Learn'" class="choices">
      <a v-for="lesson in choices" :key="lesson.path" :href="lesson.path">
        <small>{{ lesson.number }} · {{ lesson.section }}</small>
        <strong>{{ lesson.title }}</strong>
        <span>{{ lesson.description }}</span>
      </a>
    </div>
  </div>
</template>

<style scoped>
.modes, .choices { display: grid; gap: .5rem; margin-block: 1rem }
.modes { grid-template-columns: repeat(4,1fr); background: var(--paper); padding: .5rem; border-radius: 1rem }
.modes button { min-height: 44px; border-radius: .75rem; font: 600 .9rem var(--font-sans) }
.modes button:hover, .choices a:hover { background: var(--tint) }
.modes button[aria-pressed=true] { background: var(--accent); color: var(--paper) }
.choices { grid-template-columns: repeat(auto-fit,minmax(min(100%,20rem),1fr)) }
.architecture .choices a { display: grid; align-content: start; gap: .5rem; padding: 1rem; text-decoration: none; background: var(--paper); border-radius: 1rem }
.architecture .choices a:hover { background: var(--tint); opacity: 1 }
.choices small { font: .8rem var(--font-sans); color: var(--c-muted-fg) }
.choices span { color: var(--c-fg) }
@media (max-width: 42rem) { .modes { grid-template-columns: 1fr 1fr } }
</style>
