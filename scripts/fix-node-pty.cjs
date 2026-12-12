// node-pty's macOS prebuilds ship `spawn-helper` without the exec bit (and npm may skip its install scripts), which
// makes every pty spawn fail with "posix_spawnp failed". Restore it after install so packaged builds carry it too.
const fs = require('node:fs')
const path = require('node:path')

let root
try {
  root = path.dirname(require.resolve('node-pty/package.json'))
} catch {
  process.exit(0)
}
for (const dir of ['build/Release', ...fs.readdirSync(path.join(root, 'prebuilds')).map((d) => `prebuilds/${d}`)]) {
  const helper = path.join(root, dir, 'spawn-helper')
  if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755)
}
