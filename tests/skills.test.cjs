const assert = require('node:assert/strict')
const test = require('node:test')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { listSkills } = require('../electron/skills.cjs')

test('skill picker prefers project skills, uses provider directories and skips invalid manifests', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codeboard-skills-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const project = join(home, 'project')
  async function skill(base, folder, name, description) {
    const dir = join(base, folder, 'skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), `---\nname: "${name}"\ndescription: ${description}\n---\nprivate body`)
  }
  await skill(home, '.codex', 'example', 'user copy')
  await skill(project, '.agents', 'example', '>\n  Local project\n  instructions')
  await skill(project, '.agents', 'invalid name', 'invalid')
  await skill(home, '.claude', 'review', 'Claude only')
  const codex = await listSkills(project, 'codex', home)
  assert.deepEqual(codex, [{ name: 'example', description: 'Local project instructions', path: join(project, '.agents/skills/example/SKILL.md') }])
  assert.deepEqual((await listSkills(project, 'claude', home)).map(s => s.name), ['example', 'review'])
})
