// Re-record the README clips, one after another: `npm run demo` (all) or `npm run demo -- threads files` (some).
// The previews clip needs a booted iOS simulator, so it's skipped unless CODEBOARD_DEMO_UDID is set (see README.md).
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { here } from './lib.mjs'

const ALL = ['hero', 'threads', 'pull-out', 'files', 'previews', 'widgets']
const picked = process.argv.slice(2)
const unknown = picked.filter((n) => !ALL.includes(n))
if (unknown.length) throw new Error(`Unknown clip: ${unknown.join(', ')}. Choose from ${ALL.join(', ')}.`)

const failed = []
for (const name of picked.length ? picked : ALL) {
  if (name === 'previews' && !process.env.CODEBOARD_DEMO_UDID) {
    console.log('Skipping previews: set CODEBOARD_DEMO_UDID to a booted simulator to record it.')
    continue
  }
  console.log(`Recording ${name}…`)
  const r = spawnSync(process.execPath, [join(here, `record-${name}.mjs`)], { stdio: 'inherit' })
  if (r.status !== 0) failed.push(name)
}
if (failed.length) {
  console.error(`Failed: ${failed.join(', ')} (see docs/failure-<name>.png)`)
  process.exit(1)
}
