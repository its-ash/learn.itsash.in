<script setup lang="ts">
type Chapter = { path: string; words: number; section: string }
const props = defineProps<{ course: { path: string; chapters: Chapter[] }; chapter?: Chapter }>()
const bookmarks = ref<string[]>([])
const completed = ref<string[]>([])
const status = ref('')
const busy = ref(false)
const count = computed(() => props.course.chapters.filter(c => completed.value.includes(c.path)).length)
function read(key: string): string[] {
  const values = JSON.parse(localStorage.getItem(key) || '[]')
  return Array.isArray(values) ? values.filter(v => typeof v === 'string') : []
}
onMounted(() => {
  try {
    bookmarks.value = read('bookmarks')
    completed.value = read('completed')
    if (props.chapter) localStorage.setItem('lastChapter', props.chapter.path)
  } catch { status.value = 'Reading history is unavailable on this device.' }
})
function toggle(key: 'bookmarks' | 'completed') {
  const path = props.chapter?.path
  if (!path) return
  try {
    const values = new Set(read(key))
    if (values.has(path)) values.delete(path)
    else values.add(path)
    localStorage.setItem(key, JSON.stringify([...values]))
    const list = key === 'bookmarks' ? bookmarks : completed
    list.value = [...values]
    status.value = ''
  } catch { status.value = 'Could not save. Check browser storage.' }
}
async function download() {
  if (!navigator.serviceWorker?.controller) {
    status.value = 'Offline mode needs an active service worker. Reload after installation.'
    return
  }
  busy.value = true
  try {
    const pages = [props.course, ...props.course.chapters]
    for (const [i, item] of pages.entries()) {
      status.value = 'Downloading ' + (i + 1) + ' of ' + pages.length
      for (const suffix of ['/', '/_payload.json']) {
        const response = await fetch(item.path + suffix)
        if (!response.ok) throw Error()
        await response.arrayBuffer()
        if (!await caches.match(item.path + (suffix === '/' ? '' : suffix))) throw Error()
      }
    }
    status.value = 'Course ready offline on this device.'
  } catch { status.value = 'Download incomplete. Check connection and storage, then retry.' }
  finally { busy.value = false }
}
</script>

<template>
  <div class="study-tools">
    <span>{{ count }} of {{ course.chapters.length }} complete</span>
    <template v-if="chapter">
      <span>{{ chapter.section }} · {{ Math.ceil(chapter.words / 200) }} min read</span>
      <button class="study-action" :aria-pressed="bookmarks.includes(chapter.path)" @click="toggle('bookmarks')">
        {{ bookmarks.includes(chapter.path) ? 'Saved' : 'Save' }}
      </button>
      <button class="study-action" :aria-pressed="completed.includes(chapter.path)" @click="toggle('completed')">
        {{ completed.includes(chapter.path) ? 'Completed' : 'Mark complete' }}
      </button>
    </template>
    <button v-else class="study-action" :disabled="busy" @click="download">Download course</button>
    <span role="status">{{ status }}</span>
  </div>
</template>
