import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = 'docs'
const shell = ['/', '/_payload.json', '/site.webmanifest', '/favicon.svg', '/book-180.png', '/book-192.png', '/book-512.png']
for (const file of readdirSync(dir, { recursive: true })) {
  if (/^_nuxt\/.*\.(js|css|json|woff2?|wasm)$/.test(file))
    shell.push('/' + file)
}
const worker = readFileSync(new URL('./worker.js', import.meta.url), 'utf8')
writeFileSync(join(dir, 'sw.js'), `const version = 'learn-${Date.now()}'\nconst shell = ${JSON.stringify(shell)}\n${worker}`)
