<script setup lang="ts">
import catalog from '../../generated/catalog.json'

const route = useRoute()
const search = ref(typeof route.query.q === 'string' ? route.query.q : '')
const field = ref<HTMLInputElement>()
const groups = ['All topics', ...new Set(catalog.map(t => t.category))]
const selected = ref(0)
const saved = ref<string[]>([])
const savedOnly = ref(false)
const resume = ref('')
const full = shallowRef<Record<string,string>>()
const loading = ref(false)
const failed = ref(false)
onMounted(() => {
  try {
    const items = JSON.parse(localStorage.getItem('bookmarks') || '[]')
    if (Array.isArray(items)) saved.value = items
    resume.value = localStorage.getItem('lastChapter') || ''
  } catch { saved.value = [] }
})
const last = computed(() => catalog.flatMap(t => t.chapters).find(c => c.path === resume.value))
async function expand() {
  loading.value = true
  failed.value = false
  try { full.value = await $fetch<Record<string,string>>('/search-index.json') }
  catch { failed.value = true }
  finally { loading.value = false }
}

useSeoMeta({ title: 'Learning library | Learn', description: 'Browse programming courses and search individual chapters.' })

const query = computed(() => search.value.trim().toLowerCase())
const results = computed(() => catalog.flatMap(({path, name, icon, category, chapters}) => {
  if (selected.value && groups[selected.value] !== category) return []
  const matches = chapters.filter(p => (!savedOnly.value || saved.value.includes(p.path)) &&
    ([name, p.path, p.title, p.description, p.section, ...p.tags].join(' ').toLowerCase().includes(query.value)
    || full.value?.[p.path]?.includes(query.value)))
  const items: { path: string; name: string; icon: string; detail: string }[] = []
  if (!savedOnly.value && (!query.value || (name + ' ' + path).toLowerCase().includes(query.value)))
    items.push({ path, name, icon, detail: chapters.length + ' chapters' })
  if (query.value || savedOnly.value)
    for (const p of matches) items.push({ path: p.path, name: p.title || p.path, icon, detail: name })
  return items
}))
function reset() {
  search.value = ''
  savedOnly.value = false
  selected.value = 0
  field.value?.focus()
}
</script>

<template>
  <section class="wrap library">
    <div class="intro">
      <div>
        <h1>Learning library</h1>
        <p>Pick a topic or jump straight to a chapter.</p>
        <label class="search">
          <Icon name="ph:magnifying-glass" size="22" />
          <input ref="field" v-model="search" type="search" placeholder="Search topics and chapters" aria-label="Search topics and chapters"
            @keydown.enter="results[0] && navigateTo(results[0].path, { external: true })">
        </label>
      </div>
      <svg class="books" viewBox="0 0 300 166" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
        <ellipse cx="151" cy="147" rx="137" ry="10" fill="currentColor" opacity=".09"/>
        <defs>
          <g id="volume">
            <path d="M184 0H16C-5 0-5 32 16 32H184Z" fill="currentColor"/>
            <path d="M184 4H54C38 4 38 28 54 28H184Q178 16 184 4Z" fill="var(--paper)"/>
            <path d="M54 12h117M62 19h116" opacity=".32"/>
            <path d="M14 5v22M20 5v22" stroke="var(--paper)"/>
          </g>
        </defs>
        <use href="#volume" transform="translate(51 114) scale(1.13 1)"/>
        <use href="#volume" transform="translate(232 82) scale(-1 1)"/>
        <g transform="translate(47 52) rotate(-7)">
          <use href="#volume"/>
          <path d="M125 16h19v39l-10-9-9 9Z" fill="var(--tint)"/>
        </g>
        <path d="M250 20q0 18 16 18-16 0-16 18 0-18-16-18 16 0 16-18Z M27 60v18m-9-9h18M103 8v16m-8-8h16"/>
      </svg>
    </div>
    <a v-if="last" class="resume" :href="last.path">Continue reading · {{ last.title }}</a>
    <div class="filters">
      <div role="group" aria-label="Filter by topic">
        <button v-for="(group,i) in groups" :key="group" :aria-pressed="selected === i" @click="selected = i">{{ group }}</button>
        <button :aria-pressed="savedOnly" @click="savedOnly = !savedOnly">Saved</button>
      </div>
      <span role="status">{{ results.length }} {{ query || savedOnly ? 'results' : 'topics' }}</span>
    </div>
    <button v-if="query && !full" class="study-action mb-4" :disabled="loading" @click="expand">
      {{ loading ? 'Searching…' : failed ? 'Search unavailable · Retry' : 'Search inside lessons' }}
    </button>
    <div v-if="results.length" class="tiles" :class="{ matches: query || savedOnly }">
      <a v-for="item in results" :key="item.path" :href="item.path" class="tile">
        <span class="symbol"><Icon :name="item.icon" size="26" /></span>
        <div><h2>{{ item.name }}</h2><small>{{ item.detail }}</small></div>
        <Icon name="ph:arrow-right" size="20" />
      </a>
    </div>
    <p v-else>No matches. <button class="underline" @click="reset">Clear search and filters</button></p>
  </section>
</template>
