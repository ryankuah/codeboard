// List metadata only. The selected agent reads the manifest when the user invokes a skill.
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

async function describe(dir) {
  const file = path.join(dir, 'SKILL.md')
  let handle
  try {
    if (!(await fs.stat(file)).isFile()) return
    handle = await fs.open(file, 'r')
    const buf = Buffer.alloc(16384)
    const { bytesRead } = await handle.read(buf)
    const header = buf.toString('utf8', 0, bytesRead).replaceAll('\r', '').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1] || ''
    function field(key) {
      const value = header.match(new RegExp('^' + key + ':[ \\t]*(.*)$', 'm'))?.[1]?.trim() || ''
      if (/^[>|][-+]?$/.test(value)) return header.split(key + ':')[1].split('\n').slice(1).join('\n').match(/^(?:[ \t]+[^\n]*\n?)+/)?.[0]?.trim().replace(/\s+/g, ' ') || ''
      return value.replace(/^(['"])(.*)\1$/, '$2')
    }
    const name = field('name') || path.basename(dir)
    if (/^[\w.-]{1,100}$/.test(name)) return { name, description: field('description').slice(0, 240), path: file }
  } catch {
    // Missing or unreadable manifests don't prevent other skills from loading.
  } finally {
    await handle?.close()
  }
}

async function listSkills(project, provider, home = os.homedir()) {
  const folder = { codex: '.codex', claude: '.claude', antigravity: '.agent' }[provider]
  const roots = [project, home].filter(Boolean).flatMap(base =>
    [folder, '.agents'].filter(Boolean).map(name => path.join(base, name, 'skills')))
  if (provider === 'codex') roots.push(path.join(home, '.codex', 'skills', '.system'))
  if (provider === 'antigravity') roots.push(path.join(home, '.gemini', 'antigravity', 'skills'))
  const skills = new Map()
  for (const root of roots) {
    const dirs = (await fs.readdir(root, { withFileTypes: true }).catch(() => []))
      .filter(d => !d.name.startsWith('.') && (d.isDirectory() || d.isSymbolicLink())).map(d => d.name).sort()
    for (let i = 0; i < dirs.length; i += 16) {
      const batch = await Promise.all(dirs.slice(i, i + 16).map(name => describe(path.join(root, name))))
      for (const skill of batch) if (skill && !skills.has(skill.name)) skills.set(skill.name, skill)
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
}
module.exports = { listSkills }
