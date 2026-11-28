// Direct agent runner for Codex, Claude Code, and Google Antigravity.
// Replaces the T3 Code bridge: spawns the selected local agent CLI per turn,
// applying the globally active connection & model to all planner chats.
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const EXTRA_PATHS = [
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

const PROVIDERS = [
  {
    id: 'codex',
    label: 'Codex',
    binaries: ['codex'],
    defaultModel: 'gpt-5.4',
    models: ['gpt-5.4', 'gpt-5.3-codex', 'o3', 'gpt-5.2'],
  },
  {
    id: 'claude',
    label: 'Claude Code',
    binaries: ['claude'],
    defaultModel: 'sonnet',
    models: ['sonnet', 'opus', 'haiku'],
  },
  {
    id: 'antigravity',
    label: 'Google Antigravity',
    binaries: ['antigravity', 'agy', 'gemini'],
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3-pro'],
  },
]

function buildEnv() {
  const cur = process.env.PATH || ''
  const parts = cur.split(path.delimiter).filter(Boolean)
  for (const dir of EXTRA_PATHS) if (!parts.includes(dir)) parts.push(dir)
  return { ...process.env, PATH: parts.join(path.delimiter) }
}

function findBinary(names) {
  const env = buildEnv()
  const dirs = env.PATH.split(path.delimiter).filter(Boolean)
  for (const name of names) {
    if (!name) continue
    if (name.includes(path.sep)) {
      if (fs.existsSync(name)) return name
      continue
    }
    for (const dir of dirs) {
      const full = path.join(dir, name)
      try {
        fs.accessSync(full, fs.constants.X_OK)
        return full
      } catch {
        /* keep looking */
      }
    }
  }
  return ''
}

function detectProviders(fakeMode) {
  return PROVIDERS.map((p) => {
    const found = fakeMode ? p.binaries[0] : findBinary(p.binaries)
    return {
      id: p.id,
      label: p.label,
      installed: Boolean(found),
      command: found || p.binaries[0],
      defaultModel: p.defaultModel,
      models: p.models,
    }
  })
}

function resolveCommand(providerId, custom) {
  if (custom && custom.trim()) {
    const hit = findBinary([custom.trim()])
    return hit || custom.trim()
  }
  const spec = PROVIDERS.find((p) => p.id === providerId)
  if (!spec) throw new Error('Unknown provider: ' + providerId)
  const hit = findBinary(spec.binaries)
  if (!hit) throw new Error(`${spec.label} CLI (${spec.binaries[0]}) was not found on PATH. Install it or set a custom command in Connections.`)
  return hit
}

function parseCodexOutput(stdout) {
  let sessionId = ''
  const messages = []
  for (const raw of stdout.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('{')) continue
    try {
      const ev = JSON.parse(line)
      if (ev.type === 'thread.started' && ev.thread_id) sessionId = String(ev.thread_id)
      if (ev.type === 'item.completed' && ev.item) {
        if (ev.item.type === 'agent_message' && typeof ev.item.text === 'string') messages.push(ev.item.text)
        else if (typeof ev.item.text === 'string' && ev.item.role === 'assistant') messages.push(ev.item.text)
      }
      if (typeof ev.result === 'string' && ev.result.trim()) messages.push(ev.result)
    } catch {
      /* ignore non-JSON line */
    }
  }
  return { sessionId, text: messages.at(-1)?.trim() || stdout.trim() }
}

function parseClaudeOutput(stdout) {
  const trimmed = stdout.trim()
  try {
    const data = JSON.parse(trimmed)
    return {
      sessionId: typeof data.session_id === 'string' ? data.session_id : '',
      text: typeof data.result === 'string' ? data.result.trim() : trimmed,
      error: data.is_error ? String(data.result || 'Claude Code returned an error') : '',
    }
  } catch {
    return { sessionId: '', text: trimmed, error: '' }
  }
}

function parseGenericOutput(stdout) {
  const trimmed = stdout.trim()
  try {
    const data = JSON.parse(trimmed)
    const text = data.result ?? data.response ?? data.text ?? data.message
    const sessionId = data.session_id ?? data.sessionId ?? data.thread_id ?? ''
    if (typeof text === 'string') return { sessionId: String(sessionId), text: text.trim() }
  } catch {
    /* plain text response */
  }
  return { sessionId: '', text: trimmed }
}

function runCli({ provider, model, command, message, cwd, planDir, sessionId, children }) {
  return new Promise((resolve, reject) => {
    let bin
    try {
      bin = resolveCommand(provider, command)
    } catch (e) {
      reject(e)
      return
    }
    const workdir = cwd && fs.existsSync(cwd) ? cwd : planDir && fs.existsSync(planDir) ? planDir : os.homedir()
    const env = buildEnv()
    let args = []
    let useStdin = true

    if (provider === 'codex') {
      if (sessionId) {
        args = ['exec', 'resume', '--json', '--skip-git-repo-check', ...(model ? ['-m', model] : []), sessionId, '-']
      } else {
        args = [
          'exec',
          '--json',
          '--skip-git-repo-check',
          ...(planDir ? ['--add-dir', planDir] : []),
          ...(model ? ['-m', model] : []),
          '-',
        ]
      }
    } else if (provider === 'claude') {
      args = [
        '-p',
        '--output-format',
        'json',
        '--permission-mode',
        'acceptEdits',
        ...(planDir ? ['--add-dir', planDir] : []),
        ...(model ? ['--model', model] : []),
        ...(sessionId ? ['--resume', sessionId] : []),
      ]
    } else {
      // Google Antigravity / Gemini CLI
      args = [...(model ? ['-m', model] : []), '-p', message]
      useStdin = false
    }

    const child = spawn(bin, args, { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    children.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (err) => {
      children.delete(child)
      reject(err)
    })
    child.on('close', (code) => {
      children.delete(child)
      if (code !== 0) {
        const detail = (stderr || stdout).trim().split('\n').slice(-4).join(' ')
        reject(new Error(detail || `${provider} exited with status ${code}`))
        return
      }
      if (provider === 'codex') {
        resolve(parseCodexOutput(stdout))
      } else if (provider === 'claude') {
        const out = parseClaudeOutput(stdout)
        if (out.error) reject(new Error(out.error))
        else resolve(out)
      } else {
        resolve(parseGenericOutput(stdout))
      }
    })
    if (useStdin) child.stdin.end(message)
    else child.stdin.end()
  })
}

// ─── Scripted in-memory runner for automated tests ──────────────────────────

function createFakeRunner() {
  const RUN_MS = Number(process.env.CODEBOARD_AGENT_RUN_MS || 450)
  const threads = new Map()
  const writePlan = (dir, rel, text) => {
    if (!dir) return
    const at = path.join(dir, rel)
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, text)
  }
  const readPlan = (dir, rel) => {
    const at = path.join(dir, rel)
    return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : ''
  }
  const addBullets = (text, heading, items) => {
    const lines = text.replace(/\r\n/g, '\n').split('\n')
    const re = new RegExp(`^##\\s+${heading}\\s*$`, 'i')
    const idx = lines.findIndex((l) => re.test(l.trim()))
    if (idx < 0) return text.trimEnd() + `\n\n## ${heading}\n\n` + items.map((x) => `- ${x}`).join('\n') + '\n'
    let end = idx + 1
    while (end < lines.length && !/^##\s+/.test(lines[end])) end++
    while (end > idx + 1 && !lines[end - 1].trim()) end--
    lines.splice(end, 0, ...items.map((x) => `- ${x}`))
    return lines.join('\n').replace(/\n*$/, '\n')
  }
  const trailer = (reply, fields) => [reply, ...fields.filter(Boolean)].join('\n')

  const planTurn = (message) => {
    const said = (/New message from the user:\n“([\s\S]*?)”\n/.exec(message) || [])[1] || ''
    const dir = (/The plan is the folder ([^\n]+)/.exec(message) || [])[1]?.trim()
    const payments = dir && readPlan(dir, 'payments/README.md') ? 'payments' : 'shared/payments'
    const create = /They asked for a new node(?: under (\S+) \()?/.exec(message)
    if (create) {
      const under = (create[1] || '').replace(/\/$/, '').replace(/^\.$/, '')
      const [title, ...rest] = said.split(':')
      const name = title.trim().split(/\s+/).slice(0, 4).join(' ')
      const id = (under ? under + '/' : '') + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      const notes = rest.join(':').trim() || said
      return {
        apply: () => writePlan(dir, id + '/README.md', '# ' + name + '\n\n- ' + notes + '\n'),
        reply: trailer(`Added ${name}${under ? ' under ' + under : ''}.`, ['@node ' + id]),
      }
    }
    if (/^replace stripe/i.test(said)) {
      return {
        reply: trailer('Payments are built on Stripe today; switching changes the whole checkout.', [
          '@node ' + payments,
          '@ask Checkout pays through Stripe. Replace it with PayPal?',
          '@option Keep Stripe',
          '@option Switch to PayPal',
        ]),
      }
    }
    if (/^switch to paypal/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, payments + '/README.md')
          const next =
            cur.replace(/^#\s+Payments/m, '# PayPal').replace(/Stripe client/i, 'PayPal client').trimEnd() +
            '\n\n## Decisions\n\n- Payment provider: PayPal (replaces Stripe — you chose it)\n'
          writePlan(dir, payments + '/README.md', next)
        },
        reply: trailer('Payments go through PayPal now.', ['@node ' + payments]),
      }
    }
    if (/\?$/.test(said) && !/^should we/i.test(said)) {
      return {
        reply: trailer('The cart total is computed in app/cart/total.ts.', ['@node checkout/cart']),
      }
    }
    if (/^should we/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          if (!cur.includes('Support more than one currency?')) {
            writePlan(dir, 'checkout/README.md', addBullets(cur, 'Open questions', ['Support more than one currency? — Detect from locale / Add a currency picker / Not yet']))
          }
        },
        reply: trailer('Stripe already handles other currencies and the cart stores one. I noted it as an open question on Checkout.', ['@node checkout']),
      }
    }
    if (/^(only|also)\b/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          writePlan(dir, 'checkout/README.md', addBullets(cur, 'Details', ['One gift card per order']))
        },
        reply: trailer('Noted one gift card per order on Checkout.', ['@node checkout']),
      }
    }
    if (/^break (.+?) into/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          const lines = cur.replace(/\r\n/g, '\n').split('\n')
          const moved = []
          const kept = []
          let inDetails = false
          for (const l of lines) {
            if (/^##\s+Details\s*$/i.test(l.trim())) inDetails = true
            else if (/^##\s+/.test(l.trim())) inDetails = false
            if (inDetails && /^\s*-\s+.*gift/i.test(l)) {
              moved.push(l.trim().replace(/^-\s+/, ''))
              continue
            }
            kept.push(l)
          }
          writePlan(dir, 'checkout/README.md', kept.join('\n'))
          writePlan(
            dir,
            'checkout/gift-cards/README.md',
            [
              '---',
              `uses: [${payments}]`,
              '---',
              '# Gift cards',
              '',
              'Redeem a gift card at checkout.',
              '',
              '## Details',
              '',
              ...moved.map((x) => `- ${x}`),
              '',
            ].join('\n'),
          )
        },
        reply: trailer('The gift card details belong together, so they are their own part now.', ['@node checkout']),
      }
    }
    if (/gift card/i.test(said)) {
      return {
        apply: () => {
          const cur = readPlan(dir, 'checkout/README.md')
          writePlan(
            dir,
            'checkout/README.md',
            addBullets(cur, 'Details', ['Shoppers can redeem a gift card on the payment step', 'The gift card balance shows before paying']),
          )
        },
        reply: trailer('Gift cards are part of checkout, so they go in its details for now.', ['@node checkout']),
      }
    }
    return { reply: trailer('Noted.', ['@node .']) }
  }

  const planRun = (message) => {
    const dirLine = /^The plan is the folder (.+)$/m.exec(message)?.[1]
    if (message.includes('Review one branch read-only.')) {
      const parent = /^Branch to split: (.+)$/m.exec(message)?.[1]
      const repo = message.includes('Inspect the repository,')
      const revised = /^User feedback: (.+)$/m.exec(message)?.[1]
      if (parent === '.' && repo) {
        return {
          reply: [
            'Catalog pages handle browsing, while checkout calls the payment service.',
            '@split Shopper journey',
            '@child Catalog\n@description Browse the prints available in the shop.',
            '@child Checkout\n@description Review the cart and place an order.',
            '@child Payments\n@description Authorize and record card payments.',
            ...(revised
              ? [
                  '@split By ownership',
                  '@child Storefront team\n@description Owns the catalog and shopping experience.',
                  '@child Payments team\n@description Maintains payment processing.',
                ]
              : [
                  '@split Code layers',
                  '@child Routes\n@description Handles requests for shop pages.',
                  '@child Data access\n@description Reads product and order records.',
                  '@child Integrations\n@description Connects checkout to outside services.',
                ]),
          ].join('\n'),
        }
      }
      if (parent === '.' && /recipe|meal/i.test(message)) {
        return {
          reply:
            'Meals and recipes can be planned separately.\n@split By capability\n@child Recipes\n@description Store ingredients and cooking instructions.\n@child Meal calendar\n@description Schedule recipes through the week.\n@split By journey\n@child Collect recipes\n@description Save recipes to the collection.\n@child Plan the week\n@description Choose meals for each day.',
        }
      }
      if (parent === '.' && !repo && !revised) return { reply: '@ask What are the main things someone would do with this project?' }
      if (parent === '.' && revised) {
        return {
          reply:
            '@split By activity\n' +
            revised
              .split(/,| and /)
              .map((name) => '@child ' + name.trim())
              .join('\n'),
        }
      }
      if (repo && parent === 'checkout') {
        return {
          reply:
            'The cart calculates totals before payment.\n@split Checkout steps\n@child Cart\n@description Review quantities and order totals.\n@child Payment\n@description Choose how to pay for the order.',
        }
      }
      if (repo && parent === 'catalog') {
        return {
          reply:
            'The catalog has listing and product routes.\n@split By screen\n@child Listing\n@description Browse the shop inventory.\n@child Product page\n@description See a print and its available sizes.',
        }
      }
      return { reply: 'This area can stand on its own.\n@leaf' }
    }
    if (message.includes('Write the reviewed tree.')) {
      const outline = message.split('Current tree (README path and exact title, in sibling order):\n')[1].split('\nThe plan is the folder')[0]
      const nodes = outline.split('\n').map((row) => {
        const [file, name] = row.split('\t')
        return { file, name, id: path.posix.dirname(file) }
      })
      return {
        apply: () => {
          for (const node of nodes) {
            const children = nodes.filter((n) => n !== node && path.posix.dirname(n.id) === node.id)
            const fm = []
            let body = node.name + '.'
            if (node.id === '.') {
              body = message.split('Project description from the user:\n')[1].split('\nCurrent tree')[0]
              if (nodes.some((n) => n.id === 'checkout')) body += '\n\n## Details\n\n- Sells art prints in three sizes'
            } else if (node.id === 'checkout') {
              if (nodes.some((n) => n.id === 'payments')) fm.push('uses: [payments]')
              body =
                'Cart to payment.\n\n## Details\n\n- Shipping address and method\n- Order confirmation email\n- Guests check out without signing in\n\n## Open questions\n\n- Do guests need an account to pay? — Yes / No'
            } else if (node.id === 'payments') {
              body = 'Stripe client.\n\n## Details\n\n- Card payments through Stripe Checkout'
            }
            if (children.length) fm.push('order: [' + children.map((n) => n.id).join(', ') + ']')
            writePlan(dirLine, node.file, (fm.length ? '---\n' + fm.join('\n') + '\n---\n' : '') + '# ' + node.name + '\n\n' + body + '\n')
          }
        },
        reply: 'Created the reviewed planner map.',
      }
    }
    return planTurn(message)
  }

  let lastConnection = null

  const queueRun = (th, message, connection) => {
    lastConnection = connection || null
    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })
    const planned = planRun(message)
    setTimeout(() => {
      if (planned.apply) planned.apply()
      th.messages.push({ role: 'assistant', runId, text: planned.reply })
      th.activeRunId = null
      th.status = 'completed'
    }, RUN_MS)
    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      if (op === 'detect') return { ok: true, value: { mode: 'fake', providers: detectProviders(true), lastConnection } }
      if (op === 'pickFolder') {
        const dir = process.env.CODEBOARD_FAKE_FOLDER || path.join(os.tmpdir(), 'sample-shop')
        fs.mkdirSync(dir, { recursive: true })
        return { ok: true, value: { folder: dir } }
      }
      if (op === 'start') {
        const id = 'th-' + crypto.randomUUID().slice(0, 8)
        const th = { id, runs: 0, messages: [], status: 'running', activeRunId: null, latestRunId: null }
        threads.set(id, th)
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection) }
      }
      if (op === 'send') {
        const th = threads.get(String(args.thread))
        if (!th) return { ok: false, error: 'Unknown thread ' + args.thread }
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection) }
      }
      if (op === 'show') {
        const th = threads.get(String(args.thread))
        if (!th) return { ok: false, error: 'Unknown thread ' + args.thread }
        return {
          ok: true,
          value: {
            thread: {
              threadId: th.id,
              status: th.status,
              latestRunId: th.latestRunId,
              activeRunId: th.activeRunId,
              runCount: th.runs,
            },
            messages: th.messages.slice(-(args.messages || 12)),
          },
        }
      }
      return { ok: false, error: 'Unknown operation ' + op }
    },
    async close() {},
  }
}

// ─── Live runner ─────────────────────────────────────────────────────────────

function createAgentBridge(dialog) {
  const mode = process.env.CODEBOARD_AGENT || 'live'
  if (mode === 'fake') return createFakeRunner()

  const threads = new Map()
  const children = new Set()

  const startTurn = (th, message, connection, root, planDir) => {
    const conn = connection && connection.provider ? connection : { provider: 'codex', model: '' }
    // Switching provider mid-planner starts a fresh CLI session on the new provider.
    if (th.provider && th.provider !== conn.provider) th.sessionId = ''
    th.provider = conn.provider
    if (root !== undefined) th.root = root
    if (planDir !== undefined) th.planDir = planDir

    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })

    runCli({
      provider: conn.provider,
      model: conn.model || '',
      command: conn.command || '',
      message,
      cwd: th.root,
      planDir: th.planDir,
      sessionId: th.sessionId,
      children,
    })
      .then((res) => {
        if (res.sessionId) th.sessionId = res.sessionId
        th.messages.push({ role: 'assistant', runId, text: res.text })
        th.activeRunId = null
        th.status = 'completed'
      })
      .catch((err) => {
        th.messages.push({ role: 'assistant', runId, text: err?.message || String(err) })
        th.activeRunId = null
        th.status = 'failed'
      })

    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      try {
        if (op === 'detect') {
          return { ok: true, value: { mode: 'live', providers: detectProviders(false) } }
        }
        if (op === 'pickFolder') {
          const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
          if (res.canceled || !res.filePaths.length) return { ok: true, value: { folder: '' } }
          return { ok: true, value: { folder: res.filePaths[0] } }
        }
        if (op === 'start') {
          const id = 'th-' + crypto.randomUUID().slice(0, 8)
          const th = {
            id,
            root: String(args.root || ''),
            planDir: String(args.planDir || ''),
            provider: '',
            sessionId: '',
            runs: 0,
            messages: [],
            status: 'running',
            activeRunId: null,
            latestRunId: null,
          }
          threads.set(id, th)
          return { ok: true, value: startTurn(th, String(args.message || ''), args.connection, th.root, th.planDir) }
        }
        if (op === 'send') {
          let th = threads.get(String(args.thread))
          // After an app restart, recreate the in-memory thread entry transparently.
          if (!th) {
            const id = String(args.thread || 'th-' + crypto.randomUUID().slice(0, 8))
            th = {
              id,
              root: String(args.root || ''),
              planDir: String(args.planDir || ''),
              provider: '',
              sessionId: '',
              runs: Number(args.runs || 0),
              messages: [],
              status: 'idle',
              activeRunId: null,
              latestRunId: null,
            }
            threads.set(id, th)
          }
          return { ok: true, value: startTurn(th, String(args.message || ''), args.connection, args.root, args.planDir) }
        }
        if (op === 'show') {
          const th = threads.get(String(args.thread))
          if (!th) {
            return {
              ok: true,
              value: {
                thread: { threadId: String(args.thread), status: 'failed', latestRunId: null, activeRunId: null, runCount: 0 },
                messages: [],
              },
            }
          }
          return {
            ok: true,
            value: {
              thread: {
                threadId: th.id,
                status: th.status,
                latestRunId: th.latestRunId,
                activeRunId: th.activeRunId,
                runCount: th.runs,
              },
              messages: th.messages.slice(-(args.messages || 12)),
            },
          }
        }
        return { ok: false, error: 'Unknown operation ' + op }
      } catch (e) {
        return { ok: false, error: e?.message || String(e) }
      }
    },
    async close() {
      for (const child of children) {
        try {
          child.kill('SIGTERM')
        } catch {
          /* already exited */
        }
      }
      children.clear()
    },
  }
}

module.exports = { createAgentBridge }
