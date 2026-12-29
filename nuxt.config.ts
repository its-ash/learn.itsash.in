import tailwindcssVite from "@tailwindcss/vite";
import catalog from "./generated/catalog.json";

import contentRoutes from "./generated/routes.json";

export default defineNuxtConfig({
  modules: [
    "@nuxt/content",
    "@nuxt/icon",
    "@nuxt/image",
    "@nuxt/scripts",
    "@nuxtjs/google-fonts",
  ],
  ssr: true,
  devtools: { enabled: false },
  compatibilityDate: "2024-04-03",
  app: {
    baseURL: "/",
    buildAssetsDir: "/_nuxt/",
    pageTransition: true,
    layoutTransition: true,
  },
  experimental: {
    payloadExtraction: true,
  },
  features: {
    inlineStyles: false,
  },
  build: {
    transpile: [],
  },
  css: ["~/assets/css/tailwind.css", "~/assets/css/main.css", "katex/dist/katex.min.css"],
  vite: {
    plugins: [tailwindcssVite()],
  },
  nitro: {
    output: {
      publicDir: "docs",
    },
    prerender: {
      crawlLinks: true,
      routes: ["/", "/sitemap.xml", ...contentRoutes, "/404.html"],
      failOnError: false,
    },
    routeRules: {
      "/site.webmanifest": { static: true },
      "/manifest.webmanifest": { redirect: "/site.webmanifest" },
      "/robots.txt": { static: true },
      "/favicon.svg": { static: true },
    },
  },
  content: {
    build: {
      markdown: {
        remarkPlugins: { 'remark-math': {} },
        rehypePlugins: { 'rehype-katex': { throwOnError: false, strict: 'ignore' } },
        highlight: {
          theme: {
            default: "github-light",
            "github-dark": "github-dark",
          },
          langs: [
            "rust",
            "python",
            "javascript",
            "typescript",
            "bash",
            "json",
            "yaml",
            "markdown",
            "sql",
            "ini",
            "xml",
            "css",
            "shell",
            "dockerfile",
            "dart",
            "go",
            "lua",
            "scala",
            "html",
            "toml",
            "diff",
          ],
        },
      },
    },
  },
  googleFonts: {
    families: {
      Inter: [400, 500, 600],
      Literata: "200..900",
      "Fira Code": [400, 500],
    },
    display: "swap",
    preconnect: true,
  },
  icon: {
    serverBundle: "local",
    clientBundle: {
      scan: true,
      icons: catalog.map(track => track.icon),
    },
  },
});
