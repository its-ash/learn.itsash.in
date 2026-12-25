<script setup lang="ts">
import catalog from '../../generated/catalog.json'
const route = useRoute()
const router = useRouter()

const normalizePath = (p: string) => (p.replace(/\/+$/, '') || '/')

const { data: page, pending } = await useAsyncData(
  () => 'page-' + normalizePath(route.path),
  async () => {
    const path = normalizePath(route.path)
    const found = await queryCollection('content').path(path).first()
    if (found) return found

    const readmePath = path === '/' ? '/readme' : path + '/readme'
    const readme = await queryCollection('content').path(readmePath).first()
    if (readme) {
      if (import.meta.server) {
        throw createError({ statusCode: 307, statusMessage: 'Redirect', data: { location: readmePath } })
      }
      router.replace(readmePath)
      return readme
    }

    return null
  },
  { watch: [() => route.path] }
)

watch(
  [page, pending],
  () => {
    if (!pending.value && !page.value) {
      throw createError({ statusCode: 404, statusMessage: 'Page not found', fatal: true })
    }
  },
  { immediate: true }
)

const breadcrumbs = computed(() => {
  const segments = route.path.split('/').filter(Boolean)
  const crumbs: { label: string; to: string }[] = [{ label: 'Home', to: '/' }]
  let acc = ''
  for (const seg of segments) {
    acc += '/' + seg
    crumbs.push({
      label: seg
        .replace(/-/g, ' ')
        .replace(/^\d+\s+/, '')
        .replace(/\b\w/g, (c) => c.toUpperCase()),
      to: acc,
    })
  }
  return crumbs
})

const pageTitle = computed(() => {
  const title = page.value?.title || page.value?.meta?.title
  if (title) return title as string
  const h1 = page?.value?.body?.toc?.title
  if (h1) return h1
  return breadcrumbs.value.at(-1)?.label || 'Page'
})

const pageDescription = computed(() => {
  const desc = page.value?.description || page.value?.meta?.description
  if (desc) return desc as string
  const body = page.value?.body?.text || ''
  return body.slice(0, 160).replace(/\n/g, ' ').trim() + (body.length > 160 ? '...' : '')
})

const pageImage = computed(() => {
  return page.value?.meta?.image || page.value?.image || null
})

const currentUrl = computed(() => 'https://learn.itsash.in' + route.path)

const course = computed(() => catalog.find(t => t.path === '/' + route.path.split('/')[1]))
const chapter = computed(() => course.value?.chapters.find(c => c.path === normalizePath(route.path)))
const wordCount = computed(() => chapter.value?.words ?? course.value?.words ?? 0)

const neighbors = computed(() => {
  const list = course.value?.chapters ?? []
  const i = list.findIndex(c => c.path === chapter.value?.path)
  const previous = list[i - 1]
  const next = list[i + 1]
  return [
    ...(previous ? [{ ...previous, label: 'Previous' }] : []),
    ...(next ? [{ ...next, label: i < 0 ? 'Start' : 'Next' }] : []),
  ]
})

useSeoMeta({
  title: () => `${pageTitle.value} — Learn`,
  description: () => pageDescription.value,
  ogTitle: () => pageTitle.value,
  ogDescription: () => pageDescription.value,
  ogUrl: () => currentUrl.value,
  ogType: 'article',
  ogImage: () => pageImage.value || undefined,
  twitterTitle: () => pageTitle.value,
  twitterDescription: () => pageDescription.value,
  twitterImage: () => pageImage.value || undefined,
  articleAuthor: () => 'Learn',
  articleSection: () => breadcrumbs.value[1]?.label || 'Programming',
  articleTag: () => breadcrumbs.value.map(c => c.label).join(', '),
  articleModifiedTime: () => (page.value as any)?.date || new Date().toISOString(),
  articlePublishedTime: () => (page.value as any)?.date || new Date().toISOString(),
})

useHead({
  link: [
    { rel: 'canonical', href: () => currentUrl.value },
  ],
  script: [
    {
      type: 'application/ld+json',
      innerHTML: () => JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: pageTitle.value,
        description: pageDescription.value,
        url: currentUrl.value,
        author: { '@type': 'Organization', name: 'Learn' },
        publisher: { '@type': 'Organization', name: 'Learn' },
        datePublished: (page.value as any)?.date || new Date().toISOString(),
        dateModified: (page.value as any)?.date || new Date().toISOString(),
        mainEntityOfPage: { '@type': 'WebPage', '@id': currentUrl.value },
        breadcrumb: {
          '@type': 'BreadcrumbList',
          itemListElement: breadcrumbs.value.map((c, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: c.label,
            item: 'https://learn.itsash.in' + c.to,
          })),
        },
      }),
    },
    {
      type: 'application/ld+json',
      innerHTML: () => JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: breadcrumbs.value.map((c, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: c.label,
          item: 'https://learn.itsash.in' + c.to,
        })),
      }),
    },
  ],
})

definePageMeta({
  ssr: true,
})
</script>

<template>
  <section class="relative z-10 py-6 md:py-10">
    <ReadingProgress />

    <div class="wrap reader">
      <nav aria-label="Breadcrumb" itemscope itemtype="https://schema.org/BreadcrumbList"
        class="mb-6 flex flex-wrap items-center gap-1.5 font-mono text-xs uppercase tracking-widest text-c-muted-fg">
        <template v-for="(crumb, i) in breadcrumbs" :key="crumb.to">
          <meta itemprop="position" :content="i + 1" />
          <NuxtLink :to="crumb.to" itemprop="item" class="py-1 transition-opacity duration-100 hover:opacity-60"
            :class="{ 'text-c-fg': i === breadcrumbs.length - 1 }">
            <span itemprop="name">{{ crumb.label }}</span>
          </NuxtLink>
          <span v-if="i < breadcrumbs.length - 1" class="text-c-fg" aria-hidden="true">/</span>
        </template>
      </nav>

      <StudyTools v-if="course" :key="route.path" :course="course" :chapter="chapter" />
      <article class="md-prose" itemscope itemtype="https://schema.org/Article">
        <meta itemprop="author" content="Learn" />
        <meta itemprop="publisher" content="Learn" />
        <meta itemprop="wordCount" :content="wordCount" />
        <ContentRenderer v-if="page" :value="page" />
        <div v-else-if="pending" class="flex items-center justify-center py-24">
          <span class="code-spinner" style="width: 1.5rem; height: 1.5rem; border-width: 2px;" />
        </div>

      </article>
      <nav v-if="course" aria-label="Chapter navigation" class="chapter-links">
        <a v-for="link in neighbors" :key="link.path" :href="link.path">{{ link.label }} · {{ link.title }}</a>
      </nav>
    </div>
  </section>
</template>
