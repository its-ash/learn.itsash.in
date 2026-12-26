import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { parse } from 'yaml'

const search = {}
const links = []
const paths = new Set()
const catalog = []
const read = file => readFileSync(file, 'utf8')
function page(file, path) {
  const source = read(file)
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  const meta = header && parse(header[1])
  if (!meta?.title || !meta.description) throw Error(file + ' needs a title and description')
  if (meta.tags && (!Array.isArray(meta.tags) || meta.tags.some(tag => typeof tag !== 'string')))
    throw Error(file + ' needs a list of text tags')
  if (paths.has(path)) throw Error('Duplicate path ' + path)
  paths.add(path)
  const body = source.slice(header[0].length)
  const slug = path.split('/')[1]
  const textOnly = ['prompt-engineering', 'llm', 'architecture'].includes(slug)
  if (textOnly && (body.includes('::code-wrapper') || /^```/m.test(body)))
    throw Error(file + ' is in a concept/text-only track and must not contain fenced code blocks or ::code-wrapper')
  const lines = body.split(/\r?\n/)
  let fenced = false
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith('```')) continue
    const lang = line.slice(3).trim()
    if (!fenced && (!lang || !lines[i-1]?.startsWith('::code-wrapper{language="' + lang + '"')))
      throw Error(file + ' needs a matching wrapper near ' + line)
    if (fenced && (lang || lines[i+1] !== '::')) throw Error(file + ' needs a closing wrapper')
    fenced = !fenced
  }
  if (fenced) throw Error(file + ' has an unclosed fence')
  const prose = body.replace(/^```[\s\S]*?^```\s*$/gm, '')
  for (const [, href] of prose.matchAll(/\]\((\/(?!\/)[\w/-]+|\.\/[\w-]+)(?:\.md)?(?:#[^)]*)?\)/g))
    links.push([file, href.replace(/^\.\//, '/' + path.split('/')[1] + '/').replace(/\/$/, '')])
  search[path] = body.replace(/^::.*$/gm, '').replace(/\s+/g, ' ').toLowerCase()
  return { ...meta, path, words: search[path].trim().split(/\s+/).length }
}

for (const entry of readdirSync('content', { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const slug = entry.name
  if (!/^[a-z0-9-]+$/.test(slug)) throw Error('Invalid topic ' + slug)
  const dir = 'content/' + slug
  const index = dir + '/index.md'
  const track = page(index, '/' + slug)
  const numbers = new Set()
  const chapters = []
  for (const file of readdirSync(dir).sort((a,b) => a.localeCompare(b, 'en', { numeric: true }))) {
    if (!file.endsWith('.md') || file === 'index.md') continue
    const match = file.match(/^(\d+)-[\w-]+\.md$/)
    if (!match || numbers.has(+match[1])) throw Error('Invalid or duplicate chapter number in ' + file)
    numbers.add(+match[1])
    const chapter = page(dir + '/' + file, '/' + slug + '/' + file.slice(0,-3))
    chapters.push({ section: 'Foundations', tags: [], ...chapter, number: match[1] })
  }
  const missing = chapters.filter(c => !links.some(([file, path]) => file === index && path === c.path))
  if (missing.length) {
    const rows = missing.map(c => '|' + c.number + '|[' + c.title.replaceAll('|','\\|') + '](' + c.path + ')|' + c.description.replaceAll('|','\\|') + '|')
    const table = '\n\n## Additional chapters\n\n| # | Topic | Why It Matters |\n|---|---|---|\n'
    const text = read(index).trimEnd()
    writeFileSync(index, text + (text.includes('\n## Additional chapters\n') ? '\n' : table) + rows.join('\n') + '\n')
  }
  catalog.push({ name: track.title, icon: 'ph:book-open', category: 'Other', order: 100, ...track, chapters })
}
for (const [file, path] of links)
  if (path && !paths.has(path)) throw Error(file + ' links to missing page ' + path)
catalog.sort((a,b) => a.order - b.order || a.name.localeCompare(b.name))
mkdirSync('generated', { recursive: true })
writeFileSync('generated/catalog.json', JSON.stringify(catalog))
writeFileSync('generated/routes.json', JSON.stringify([...paths]))
writeFileSync('public/search-index.json', JSON.stringify(search))
console.log(catalog.length + ' courses, ' + paths.size + ' pages')
