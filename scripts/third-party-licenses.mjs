#!/usr/bin/env node
// Writes THIRD_PARTY_LICENSES.md.
//
// Renderer code is bundled by Vite, which drops each package's LICENSE file, so the notices for every package that
// ends up in the bundle are copied here. The packages come from the build's sourcemaps, so this lists exactly what
// ships. Main-process dependencies are installed inside the app with their own license files and are listed by name.
//
//   node scripts/third-party-licenses.mjs           write the file
//   node scripts/third-party-licenses.mjs --check   exit 1 if the file is out of date
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outFile = join(root, 'THIRD_PARTY_LICENSES.md')
const check = process.argv.includes('--check')

// Package roots (relative to the repo, e.g. node_modules/superdoc) bundled into the renderer.
async function rendererPackages() {
  const { build } = await import('vite')
  const outDir = mkdtempSync(join(tmpdir(), 'codeboard-licenses-'))
  try {
    await build({ root, configFile: join(root, 'vite.config.mjs'), logLevel: 'error', build: { outDir, emptyOutDir: true, sourcemap: true } })
    const roots = new Set()
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (ent.name.endsWith('.map')) {
          const map = JSON.parse(readFileSync(p, 'utf8'))
          for (const src of map.sources ?? []) {
            const abs = resolve(dirname(p), map.sourceRoot ?? '', src).split(sep).join('/')
            const at = abs.lastIndexOf('/node_modules/')
            if (at < 0) continue
            const rest = abs.slice(at + '/node_modules/'.length).split('/')
            const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]
            const pkgRoot = abs.slice(0, at + '/node_modules/'.length) + name
            const rootSlash = root.split(sep).join('/')
            if (pkgRoot.startsWith(`${rootSlash}/`)) roots.add(relative(root, pkgRoot))
          }
        }
      }
    }
    walk(outDir)
    return [...roots]
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

// Production dependencies installed into the app for the Electron main process.
function mainPackages() {
  let out
  try {
    out = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (err) {
    // npm ls exits 1 on peer-dependency problems but still prints the installed tree.
    if (!err.stdout) throw err
    out = err.stdout
  }
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && l !== root && l.includes(`${sep}node_modules${sep}`))
    .map((l) => relative(root, l))
}

function licenseText(dir) {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && /^(licen[cs]e|copying|unlicense)([.-].*)?$/i.test(e.name))
    .map((e) => e.name)
  // Prefer LICENSE over LICENSE-THIRD-PARTY and the like.
  files.sort((a, b) => a.length - b.length || a.localeCompare(b))
  return files.length ? readFileSync(join(dir, files[0]), 'utf8').replace(/\r\n/g, '\n').trim() : ''
}

function info(rel) {
  const dir = join(root, rel)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  let license = pkg.license ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l?.type ?? l).join(' OR ') : 'UNKNOWN')
  if (license && typeof license === 'object') license = license.type ?? 'UNKNOWN'
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  const url = (pkg.homepage || repo || '')
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/^(git|ssh):\/\/(git@)?/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/^github:/, 'https://github.com/')
  return { name: pkg.name, version: pkg.version, license, url, text: licenseText(dir) }
}

// SuperDoc's published build already contains these libraries (its dist imports only vue, yjs and
// @hocuspocus/provider), so the sourcemaps credit their code to `superdoc`. Their license texts come from the installed
// copy when there is one; the rest are listed with the license their projects declare.
const SUPERDOC_INCLUDES = [
  ['prosemirror-model', 'MIT'],
  ['prosemirror-state', 'MIT'],
  ['prosemirror-transform', 'MIT'],
  ['prosemirror-view', 'MIT'],
  ['prosemirror-commands', 'MIT'],
  ['prosemirror-history', 'MIT'],
  ['prosemirror-keymap', 'MIT'],
  ['prosemirror-tables', 'MIT'],
  ['prosemirror-dropcursor', 'MIT'],
  ['prosemirror-gapcursor', 'MIT'],
  ['pinia', 'MIT'],
  ['konva', 'MIT'],
  ['eventemitter3', 'MIT'],
  ['uuid', 'MIT'],
  ['buffer-crc32', 'MIT'],
  ['jszip', '(MIT OR GPL-3.0-or-later)'],
  ['xml-js', 'MIT'],
  ['sax', 'ISC or BlueOak-1.0.0'], // sax changed license within 1.x
  ['unified', 'MIT'],
  ['remark-gfm', 'MIT'],
  ['remark-stringify', 'MIT'],
  ['rehype-parse', 'MIT'],
  ['rehype-remark', 'MIT'],
  ['micromark (and its micromark-* packages)', 'MIT'],
]
function superdocIncludes() {
  return SUPERDOC_INCLUDES.map(([name, license]) => {
    const rel = [join('node_modules', 'superdoc', 'node_modules', name), join('node_modules', name)].find((r) => existsSync(join(root, r, 'package.json')))
    const local = rel ? info(rel) : undefined
    // A local copy can be a different release; its text is used only when it has the same license.
    const same = local && license.split(' or ').some((l) => l === local.license)
    return { name, version: 'inside superdoc', license, url: local?.url ?? '', text: same ? local.text : '' }
  })
}

const byName = (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true })
const uniq = (list) => [...new Map(list.map((p) => [`${p.name}@${p.version}`, p])).values()].sort(byName)

const renderer = uniq((await rendererPackages()).filter((r) => existsSync(join(root, r, 'package.json'))).map(info))
const main = uniq(mainPackages().filter((r) => existsSync(join(root, r, 'package.json'))).map(info))
const inSuperdoc = superdocIncludes()

// Identical license texts are printed once, under the packages that share them.
const groups = new Map()
for (const p of [...renderer, ...inSuperdoc]) {
  const key = p.text ? createHash('sha256').update(p.text).digest('hex') : `none:${p.license}`
  if (!groups.has(key)) groups.set(key, { text: p.text, license: p.license, pkgs: [] })
  groups.get(key).pkgs.push(p)
}

const cell = (s) => String(s).replace(/\|/g, '\\|')
const lines = []
lines.push(
  '# Third-party licenses',
  '',
  'Codeboard is licensed under the GNU Affero General Public License v3.0 or later (see [LICENSE](LICENSE)). It includes',
  'the third-party software listed below, each under its own license.',
  '',
  'This file is generated by `npm run licenses` (`scripts/third-party-licenses.mjs`). Edit the script, not this file.',
  '',
  '## SuperDoc',
  '',
  'Word documents (.docx) are edited with [SuperDoc](https://github.com/superdoc/docx-editor) (`superdoc` on npm), which',
  'is licensed under the GNU Affero General Public License v3.0 (the same text as Codeboard\'s [LICENSE](LICENSE)). Its',
  'notice reads: "SuperDoc is licensed under AGPL-3.0 or a separate commercial agreement." Source code:',
  'https://github.com/superdoc/docx-editor.',
  '',
  'Codeboard stays on the SuperDoc 1.x line. SuperDoc 2.x depends on `@superdoc/docx-engine`, which is proprietary and',
  'may not be redistributed, so it is not part of Codeboard.',
  '',
  '## Image editing',
  '',
  'Cropping, rotating and flipping images uses [Cropper.js](https://github.com/fengyuanchen/cropperjs) 1.x (MIT; its',
  'text is below). The Filerobot Image Editor was considered and not used: it requires `@scaleflex/ui` and',
  '`@scaleflex/icons`, whose license allows personal use only.',
  '',
  `## Bundled in the app window (${renderer.length} packages)`,
  '',
  '| Package | Version | License |',
  '| --- | --- | --- |',
  ...renderer.map((p) => `| ${p.url ? `[${cell(p.name)}](${p.url})` : cell(p.name)} | ${cell(p.version)} | ${cell(p.license)} |`),
  '',
  '### Included inside SuperDoc\'s build',
  '',
  'SuperDoc\'s npm package already contains code from these libraries and doesn\'t ship their license files. Where',
  'Codeboard also installs the library, its license text is copied below; for the rest, see each project.',
  '',
  '| Package | Version | License |',
  '| --- | --- | --- |',
  ...inSuperdoc.map((p) => `| ${p.url ? `[${cell(p.name)}](${p.url})` : cell(p.name)} | ${cell(p.version)} | ${cell(p.license)} |`),
  '',
  `## Installed for the main process (${main.length} packages)`,
  '',
  'These are installed inside the app with their own license files.',
  '',
  '| Package | Version | License |',
  '| --- | --- | --- |',
  ...main.map((p) => `| ${cell(p.name)} | ${cell(p.version)} | ${cell(p.license)} |`),
  '',
  '## License texts',
  '',
  'License texts of the packages bundled in the app window, as shipped in each package.',
  '',
)
for (const g of groups.values()) {
  lines.push(`### ${g.pkgs.map((p) => (p.version === 'inside superdoc' ? `${p.name} (inside superdoc)` : `${p.name} ${p.version}`)).join(', ')}`, '')
  if (g.text) lines.push('```text', g.text.replace(/```/g, "'''"), '```', '')
  else lines.push(`No license file in the package. Declared license: ${g.license}.`, '')
}
const md = lines.join('\n')

if (check) {
  const current = existsSync(outFile) ? readFileSync(outFile, 'utf8') : ''
  if (current !== md) {
    console.error('THIRD_PARTY_LICENSES.md is out of date. Run: npm run licenses')
    process.exit(1)
  }
  console.log('THIRD_PARTY_LICENSES.md is up to date.')
} else {
  writeFileSync(outFile, md)
  console.log(`Wrote THIRD_PARTY_LICENSES.md: ${renderer.length} bundled, ${main.length} main-process packages.`)
}
