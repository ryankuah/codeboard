const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const FAKE_MODELS = {
  codex: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', isDefault: true },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
  ],
  claude: [
    { id: 'opus', name: 'Opus 5.5', isDefault: true },
    { id: 'sonnet', name: 'Sonnet 5.5' },
    { id: 'haiku', name: 'Haiku 5.5' },
  ],
}

const labels = { codex: 'Codex', claude: 'Claude Code' }
const providers = Object.entries(FAKE_MODELS).map(([id, modelOptions]) => ({
  id, label: labels[id], command: id, installed: true, live: true,
  defaultModel: modelOptions[0].id, models: modelOptions.map(model => model.id), modelOptions,
}))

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
  // Scripted test fixture. Live providers receive the same plan context through runCli.
  // Optional scripted replies (used by scripts/demo) that take precedence over the fixtures below.
  const scripted = process.env.CODEBOARD_FAKE_SCRIPT ? require(process.env.CODEBOARD_FAKE_SCRIPT) : undefined
  const planTurn = (message) => {
    const custom = scripted?.(message)
    if (custom) return custom
    if (message.startsWith('MODE: CANVAS_QUESTION')) {
      const q = /User question:\n([\s\S]*)$/.exec(message)?.[1]?.trim() || ''
      const highlight = /Highlighted text: "([^"]+)"/.exec(message)?.[1] || ''
      const tags = /Derived tags: ([^\n]+)/.exec(message)?.[1] || ''
      const reply = [
        highlight ? `About **${highlight}**: ${q}` : `Answer: ${q}`,
        tags ? `Context tags: \`${tags}\`.` : 'Checked the board and linked codebase.',
      ].join('\n\n')
      return { reply }
    }
    if (message.startsWith('MODE: CANVAS_BOARD_ACTION')) {
      const currentHtml = /Current element HTML:\n```html\n([\s\S]*?)\n```/.exec(message)?.[1] || ''
      const instruction = /User request:\n([\s\S]*?)\n\nReturn ONLY/.exec(message)?.[1]?.trim() || ''
      const indexBlock = /Active board index \(all non-archived nodes\):\n([\s\S]*?)(?:\n\nConnected neighbor|\n\nPrevious prompts|\n\nCurrent element HTML)/.exec(message)?.[1] || ''

      if (/list.*events|all.*events/i.test(instruction)) {
        const nodeMatches = [...indexBlock.matchAll(/^- id: ([\w-]+) \| title: "([^"]+)"/gm)]
          .filter(([, id]) => id !== 'toddler-stage' && id !== 'event' && !id.startsWith('new-card'))
          .slice(0, 6)
        const listItems = nodeMatches
          .map(
            ([, id, title]) =>
              `<li><p><a data-canvas-link="true" href="el:${id}" data-target-id="${id}" data-rel="is a">${title}</a></p></li>`,
          )
          .join('')
        const payload = {
          summary: `Listed and tagged ${nodeMatches.length} events`,
          title: 'Events',
          kind: 'concept',
          body: `<p>Collected events from the board:</p><ul>${listItems}</ul>`,
        }
        return { reply: `<<<BOARD_ACTION>>>\n${JSON.stringify(payload, null, 2)}\n<<<END_BOARD_ACTION>>>` }
      }

      if (/live api|widget|live html/i.test(instruction)) {
        const widgetCode = '<div style="padding:8px;border:1px solid var(--border);border-radius:6px"><strong id="api-title">Live API Widget</strong><div id="api-status">Connected</div></div>'
        const esc = widgetCode.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        const payload = {
          summary: 'Added live HTML API widget',
          body: `${currentHtml ? currentHtml + '\n' : ''}<div data-type="live-widget" data-title="Live API Monitor" data-height="120" data-code="${esc}"></div>`,
        }
        return { reply: `<<<BOARD_ACTION>>>\n${JSON.stringify(payload, null, 2)}\n<<<END_BOARD_ACTION>>>` }
      }

      const payload = {
        summary: `Applied: ${instruction}`,
        body: `${currentHtml.trim() ? currentHtml.trim() + '\n' : ''}<p>AI edit: ${instruction}</p>`,
      }
      return { reply: `<<<BOARD_ACTION>>>\n${JSON.stringify(payload, null, 2)}\n<<<END_BOARD_ACTION>>>` }
    }
    if (message.startsWith('MODE: CANVAS_EDIT')) {
      const current = /Current element Markdown:\n```markdown\n([\s\S]*?)\n```/.exec(message)?.[1] || ''
      const instruction = /Edit request:\n([\s\S]*?)\n\nReturn ONLY/.exec(message)?.[1]?.trim() || ''
      const updated = (current.trimEnd() ? current.trimEnd() + '\n\n' : '') + `- AI edit: ${instruction}`
      return { reply: `<<<UPDATED_ELEMENT>>>\n${updated}\n<<<END_ELEMENT>>>` }
    }
    const said = /New message from the user:\n“([\s\S]*?)”\n/.exec(message)?.[1] || ''
    const dir = /The plan is the folder (.+)/.exec(message)?.[1]
    const node = /^Selected node: (.+)$/m.exec(message)?.[1]
    if (!dir || !node) return { reply: 'Missing node context.' }
    const file = (id) => id === '.' ? 'README.md' : id + '/README.md'
    const note = (id, text) => writePlan(dir, file(id), addBullets(readPlan(dir, file(id)), 'Notes', [text]))
    const rule = /^\[([^\]]+)\] Healing:.*\n  - Healing only works on the living\.?$/m.exec(message)?.[1]
    if (said === 'How does healing work?' && rule) return { reply: 'Healing can only be used on someone living.\n@answer' }
    if (said === 'The healer revives the dead king' && rule) {
      const options = ['Keep the king alive', 'Make the king an exception', 'Change the healing rule']
      const chosen = options.find(o => message.includes('"resolution":"' + o + '"'))
      if (!chosen) return {
        apply: () => note(node, 'The healer revives the dead king.'),
        reply: [
          'The proposed quest would bring the king back to life.',
          '@step Add the revival to the quest.',
          '@step Check the healing rule in Story lore.',
          '@change ' + JSON.stringify({ node, detail: 'Add the revival to the quest.' }),
          '@conflict ' + JSON.stringify({ node: rule, question: 'The quest revives the dead king. Story lore limits healing to the living.', options }),
          '@review blocked', '@node ' + node,
        ].join('\n'),
      }
      return {
        apply: () => {
          if (chosen === options[1]) note(rule, 'Exception: the healer can revive the king.')
          if (chosen === options[2]) writePlan(dir, file(rule), readPlan(dir, file(rule)).replace('only works on the living', 'can restore the living and the dead'))
          note(node, chosen === options[0] ? 'The healer saves the living king.' : chosen === options[1] ? 'The healer revives the king as an exception.' : 'The healer revives the dead king.')
        },
        reply: 'The revised quest follows your resolution.\n@review ready\n@node ' + node,
      }
    }
    if (said === 'Draw the flow') return {
      apply: () => {
        writePlan(dir, node + '/flow.html', '<div id="probe" style="height:300px;background:var(--chart-1)">Draft flow</div>')
        writePlan(dir, file(node), readPlan(dir, file(node)).trimEnd() + '\n\n![Draft flow](flow.html)\n')
      },
      reply: 'Add a flow.\n@review ready\n@node ' + node,
    }
    if (message.includes("\nCreate a new node from the user's description and link it from [")) {
      const [title, ...body] = said.split(':')
      const name = title.trim() || 'Idea'
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'idea'
      return {
        apply: () => {
          writePlan(dir, file(id), `# ${name}\n\n## Notes\n- ${body.join(':').trim() || name}\n`)
          writePlan(dir, file(node), addBullets(readPlan(dir, file(node)), 'Parts', [`[[${name}]]`]))
        },
        reply: `Add ${name} as a part of this node.\n@step Link ${name} from the selected node.\n@review ready\n@node ${id}`,
      }
    }
    return { apply: () => note(node, said), reply: `Add the requested note.\n@review ready\n@node ${node}` }
  }

  const setups = []
  let lastConnection = null

  const queueRun = (th, message, connection) => {
    lastConnection = connection || null
    const ordinal = ++th.runs
    const runId = `run:thread:${th.id}:ordinal:${ordinal}`
    th.latestRunId = runId
    th.activeRunId = runId
    th.status = 'running'
    th.messages.push({ role: 'user', runId, text: message })
    const planned = planTurn(message)
    th.timer = setTimeout(() => {
      if (planned.apply) planned.apply()
      th.messages.push({ role: 'assistant', runId, text: planned.reply })
      th.activeRunId = null
      th.status = 'completed'
    }, RUN_MS)
    return { threadId: th.id, runId }
  }

  return {
    async handle(op, args = {}) {
      if (op === 'detect') return { ok: true, value: { mode: 'fake', providers, lastConnection, setups } }
      if (op === 'connect') {
        setups.push(args.connection.provider)
        return { ok: true, value: providers.find(p => p.id === args.connection.provider) }
      }
      if (op === 'cancelConnect') return { ok: true }
      if (op === 'start' || op === 'send') {
        const id = op === 'send' ? String(args.thread) : 'th-' + crypto.randomUUID().slice(0, 8)
        const th = threads.get(id) ?? { id, runs: Number(args.runs || 0), messages: [], status: 'running', activeRunId: null, latestRunId: null }
        threads.set(id, th)
        return { ok: true, value: queueRun(th, String(args.message || ''), args.connection) }
      }
      if (op === 'cancel') {
        const th = threads.get(args.thread)
        if (th) { clearTimeout(th.timer); th.activeRunId = null; th.status = 'interrupted' }
        return { ok: true, value: true }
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
    close() { for (const thread of threads.values()) clearTimeout(thread.timer) },
  }
}

module.exports = { createFakeRunner }
