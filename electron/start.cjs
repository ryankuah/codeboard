const { spawn } = require('node:child_process')

const env = { ...process.env }
// Integrated terminals can inherit this flag from their Electron host.
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(require('electron'), ['.'], { env, stdio: 'inherit' })
child.on('exit', (code) => (process.exitCode = code ?? 1))
