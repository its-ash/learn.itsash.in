<script setup lang="ts">
const route = useRoute()

useHead({
  htmlAttrs: { lang: 'en' },
  title: 'Learn',
  meta: [
    { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
    { name: 'theme-color', content: '#000000' },
    { name: 'charset', content: 'utf-8' },
    { name: 'robots', content: 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1' },
    { name: 'author', content: 'Learn' },
    { name: 'format-detection', content: 'telephone=no' },
    { 'http-equiv': 'X-UA-Compatible', content: 'IE=edge' },
  ],
  link: [
    { rel: 'canonical', href: () => 'https://learn.itsash.in' + (route.path || '/') },
    { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
    { rel: 'manifest', href: '/site.webmanifest' },
    { rel: 'apple-touch-icon', href: '/book-180.png' },
    { rel: 'preconnect', href: 'https://fonts.googleapis.com', crossorigin: '' },
    { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
    { rel: 'dns-prefetch', href: 'https://fonts.googleapis.com' },
  ],
  script: [
    {
      async: true,
      src: 'https://www.googletagmanager.com/gtag/js?id=G-J1LB55YZY2',
    },
    {
      innerHTML: `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
gtag('config', 'G-J1LB55YZY2');`,
    },
    {
      type: 'application/ld+json',
      innerHTML: JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: 'Learn',
        url: 'https://learn.itsash.in',
        description: 'A personal reading space built with Nuxt Content — Rust curriculum, programming guides, and technical documentation.',
        potentialAction: {
          '@type': 'SearchAction',
          target: 'https://learn.itsash.in/?q={search_term_string}',
          'query-input': 'required name=search_term_string',
        },
      }),
    },
  ],
})

useSeoMeta({
  ogSiteName: 'Learn',
  ogType: 'website',
  twitterCard: 'summary_large_image',
  twitterSite: '@learn',
})
onMounted(() => {
  if (import.meta.env.PROD && 'serviceWorker' in navigator)
    navigator.serviceWorker.register('/sw.js').catch(console.error)
})
</script>

<template>
  <div class="min-h-screen font-sans antialiased">
    <AppHeader />

    <main class="relative">
      <NuxtPage />
    </main>

    <footer class="wrap"><a href="https://its-ash.github.io/">its-ash.github.io</a></footer>
  </div>
</template>
