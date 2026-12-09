// General ACP (Agent Client Protocol) JSON-RPC 2.0 adapter with Antigravity (`agy acp`) support.
// Reimplemented cleanly in plain Node.js from T3 Code's effect-acp + provider-acp + AntigravityAdapterV2:
// - Expects `agy` to be installed and signed in already (no installer)
// - Version-aware: >=1.5.0 steers mid-turn + adds cachedReadTokens; 1.4.x queues; >=1.5.1 full model catalog
// - Dual-shape initialize (detects v2 via `'info' in res`, fs.writeTextFile=false to keep native diffs)
// - Maps agent_thought_chunk, agent_message_chunk, tool_call/tool_call_update (incl. update_steps->plan
//   and non-zero execute exitCode->failed), plan/plan_update, usage_update, compaction_update, notice
// - Handles session/request_permission (incl. interaction_* questions + agy.security.warning),
//   elicitation/create (sorting qN numerically), fs/read_text_file, and session/fork when advertised.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const {
  attachStderrTail,
  countPatchStats,
  createDeltaCoalescer,
  createThreadLogger,
  createTurnWatchdog,
  EXIT_STATUS_GRACE_MS,
  gteSemver,
  killProcessGroup,
  parseSemver,
  PINNED_VERSIONS,
  spawnInProcessGroup,
  truncateHead,
  truncateTail,
  validCwd,
} = require('./runtime-utils.cjs')

const INIT_TIMEOUT_MS = 90_000
const RPC_TIMEOUT_MS = 120_000
const AUTH_STDOUT_PREFIX = 'Open the following link to authenticate the ACP server:'
const MAX_READ_BYTES = 8 * 1024 * 1024

function buildAcpEnv(baseEnv) {
  const env = { ...baseEnv }
  delete env.CHROME_CRASHPAD_PIPE_NAME
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true' // must be "true", not "1" (Antigravity 1.5 quirk)
  env.PYTHONUNBUFFERED = '1'
  return env
}

function classifyAcpToolKind(kind, title, rawName) {
  const k = String(kind || '').toLowerCase()
  const t = String(title || rawName || '').toLowerCase()
  if (k === 'execute' || /\brun_command\b|\bbash\b|\bterminal\b/.test(t)) return 'command'
  if (k === 'edit' || k === 'delete' || k === 'move') return 'edit'
  if (k === 'read' || /\bview_file\b|\bread_file\b/.test(t)) return 'read'
  if (k === 'fetch' || /\bsearch_web\b|\bweb_search\b|\bfetch\b/.test(t)) return 'web'
  if (k === 'search' || /\bgrep\b|\bfind\b|\bglob\b/.test(t)) return 'search'
  if (/\bsubagent\b|\binvoke_subagent\b|\bswarm\b/.test(t)) return 'subagent'
  return 'mcp'
}

function extractAcpText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (typeof content.text === 'string') return content.text
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (!item) return ''
        if (typeof item === 'string') return item
        if (typeof item.text === 'string') return item.text
        if (item.content && typeof item.content.text === 'string') return item.content.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function extractCommandLine(rawInput, rawOutput) {
  for (const obj of [rawInput, rawOutput]) {
    if (!obj || typeof obj !== 'object') continue
    for (const k of ['CommandLine', 'command_line', 'commandLine', 'command']) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim()
    }
  }
  return undefined
}

function extractExitCode(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'object') return undefined
  for (const k of ['exitCode', 'exit_code', 'ExitCode']) {
    if (typeof rawOutput[k] === 'number') return rawOutput[k]
  }
  return undefined
}

function extractCombinedOutput(rawOutput, content) {
  if (rawOutput && typeof rawOutput === 'object') {
    for (const k of ['combinedOutput', 'combined_output', 'output', 'stdout']) {
      if (typeof rawOutput[k] === 'string' && rawOutput[k]) return rawOutput[k]
    }
  }
  return extractAcpText(content)
}

function buildSnippetPatch(rawInput, filePath) {
  if (!rawInput || typeof rawInput !== 'object') return ''
  const target = rawInput.TargetContent ?? rawInput.target_content ?? rawInput.Target ?? ''
  const repl = rawInput.ReplacementContent ?? rawInput.replacement_content ?? rawInput.Replacement ?? ''
  if (!target && !repl) return ''
  const lines = [`--- a/${filePath || 'file'}`, `+++ b/${filePath || 'file'}`, '@@ -1 +1 @@']
  if (target) for (const l of String(target).split(/\r?\n/)) lines.push('-' + l)
  if (repl) for (const l of String(repl).split(/\r?\n/)) lines.push('+' + l)
  return lines.join('\n')
}

function safeReadScopedFile(cwd, reqPath, line, limit) {
  const root = fs.existsSync(cwd) ? fs.realpathSync(cwd) : path.resolve(cwd)
  const resolved = path.resolve(root, String(reqPath || ''))
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Path escapes workspace')
  }
  if (!fs.existsSync(resolved)) throw new Error('File not found')
  const real = fs.realpathSync(resolved)
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error('Symlink escapes workspace')
  }
  const st = fs.statSync(real)
  if (!st.isFile()) throw new Error('Not a regular file')
  if (st.size > MAX_READ_BYTES) throw new Error('File exceeds 8 MiB limit')
  const buf = fs.readFileSync(real)
  if (buf.includes(0)) throw new Error('Binary files cannot be read as text')
  const text = buf.toString('utf8')
  if (typeof line === 'number' && line >= 1) {
    const all = text.split('\n')
    const start = Math.max(0, line - 1)
    const slice = typeof limit === 'number' && limit > 0 ? all.slice(start, start + limit) : all.slice(start)
    return slice.join('\n')
  }
  return text
}

function parseAcpQuestionsFromElicitation(schema) {
  const props = schema?.properties
  if (!props || typeof props !== 'object') return []
  const keys = Object.keys(props).filter((k) => !k.endsWith('_other'))
  // Antigravity sends keys lexically (q1, q10, q2); sort ^q\d+$ numerically.
  keys.sort((a, b) => {
    const ma = /^q(\d+)$/.exec(a)
    const mb = /^q(\d+)$/.exec(b)
    if (ma && mb) return Number(ma[1]) - Number(mb[1])
    return a.localeCompare(b)
  })
  return keys.map((key, idx) => {
    const field = props[key] || {}
    const hasOther = Boolean(props[`${key}_other`])
    const opts = Array.isArray(field.enum)
      ? field.enum.map((v) => ({ label: String(v) }))
      : Array.isArray(field.oneOf)
        ? field.oneOf.map((o) => ({ label: String(o.title || o.const || ''), id: o.const ? String(o.const) : undefined }))
        : Array.isArray(field.items?.enum)
          ? field.items.enum.map((v) => ({ label: String(v) }))
          : undefined
    return {
      id: key,
      header: `Question ${idx + 1}`,
      question: String(field.title || field.description || key),
      options: opts,
      multiSelect: field.type === 'array',
      allowCustomAnswer: hasOther || !opts,
    }
  })
}

function createAcpRuntime({ resolveCommand, envForCli, providerId = 'antigravity', defaultArgs = ['acp'] }) {
  const sessions = new Map() // cardThreadId -> active ACP process/session state
  const pendingUserRequests = new Map() // requestId -> { resolve, cardThreadId }

  function closeSession(key, reason) {
    const s = sessions.get(key)
    if (!s) return
    sessions.delete(key)
    if (s.rl) {
      try {
        s.rl.close()
      } catch {
        /* ignore */
      }
    }
    if (s.proc?.pid) killProcessGroup(s.proc.pid, 1500)
    const tail = s.stderrTail?.excerpt?.(400) || ''
    const detail = tail && !String(reason || '').includes(tail) ? `${reason || 'ACP process exited'}\n${tail}` : reason || 'ACP process exited'
    for (const [, w] of s.pendingRpc) {
      clearTimeout(w.timer)
      w.reject(new Error(detail))
    }
    s.pendingRpc.clear()
    for (const [reqId, r] of pendingUserRequests) {
      if (r.cardThreadId === key) {
        pendingUserRequests.delete(reqId)
        r.resolve({ decision: 'cancel', cancelled: true })
      }
    }
    if (s.activeTurn) {
      s.activeTurn.cleanup()
      s.activeTurn.reject(new Error(detail))
      s.activeTurn = null
    }
  }

  async function spawnSessionProcess(key, { command, cwd, logger }) {
    const bin = resolveCommand(providerId, command)
    const proc = spawnInProcessGroup(bin, defaultArgs, {
      cwd,
      env: buildAcpEnv(envForCli()),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stderrTail = attachStderrTail(proc.stderr, {
      onChunk: (chunk) => logger.write('stderr', chunk),
    })

    const state = {
      key,
      proc,
      rl: null,
      stderrTail,
      cwd,
      logger,
      nextRpcId: 1,
      pendingRpc: new Map(),
      v2: false,
      version: '',
      supportsMidTurnSteer: false,
      supportsFullModels: false,
      geminiPromptUsage: false,
      supportsFork: false,
      acpSessionId: '',
      configOptions: [],
      trackedTools: new Map(), // toolCallId -> state
      updateStepsToolIds: new Set(),
      activeTurn: null,
      promptQueue: [],
    }

    const sendRaw = (obj) => {
      if (!state.proc?.stdin?.writable) throw new Error('ACP process is not running')
      state.logger.write('out', obj)
      state.proc.stdin.write(JSON.stringify(obj) + '\n')
    }

    state.rpc = (method, params, timeoutMs = RPC_TIMEOUT_MS) => {
      const id = state.nextRpcId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          state.pendingRpc.delete(id)
          reject(new Error(`ACP RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`))
        }, timeoutMs)
        timer.unref?.()
        state.pendingRpc.set(id, { resolve, reject, timer })
        try {
          sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
        } catch (err) {
          clearTimeout(timer)
          state.pendingRpc.delete(id)
          reject(err)
        }
      })
    }

    state.notify = (method, params) => {
      sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
    }

    state.respond = (rpcId, result) => {
      try {
        sendRaw({ jsonrpc: '2.0', id: rpcId, result })
      } catch {
        /* ignore */
      }
    }

    state.respondError = (rpcId, code, message) => {
      try {
        sendRaw({ jsonrpc: '2.0', id: rpcId, error: { code, message } })
      } catch {
        /* ignore */
      }
    }

    const handleServerRequest = (msg) => {
      const { id: rpcId, method, params = {} } = msg
      state.logger.write('in', msg)
      const turn = state.activeTurn
      turn?.watchdog?.touch()

      if (method === 'fs/read_text_file') {
        try {
          const content = safeReadScopedFile(state.cwd, params.path, params.line, params.limit)
          state.respond(rpcId, { content })
        } catch (err) {
          state.respondError(rpcId, -32000, err.message)
        }
        return
      }

      if (method === 'session/request_permission') {
        const tc = params.toolCall || {}
        const tracked = tc.toolCallId ? state.trackedTools.get(tc.toolCallId) : undefined
        const mergedTc = { ...(tracked || {}), ...tc }
        const opts = Array.isArray(params.options) ? params.options : []
        const isQuestion = typeof mergedTc.toolCallId === 'string' && mergedTc.toolCallId.startsWith('interaction_')

        if (!turn) {
          const allowOpt = opts.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') || opts[0]
          state.respond(rpcId, { outcome: allowOpt ? { outcome: 'selected', optionId: allowOpt.optionId } : { outcome: 'cancelled' } })
          return
        }

        // Auto-allow workspace operations when not readOnly and not a user question
        const kind = classifyAcpToolKind(mergedTc.kind, mergedTc.title, mergedTc.name)
        if (!isQuestion && !turn.readOnly && (kind === 'read' || kind === 'search' || kind === 'edit' || kind === 'mcp')) {
          const allowOnce = opts.find((o) => o.kind === 'allow_once') || opts.find((o) => o.kind === 'allow_always') || opts[0]
          if (allowOnce) {
            state.respond(rpcId, { outcome: { outcome: 'selected', optionId: allowOnce.optionId } })
            return
          }
        }

        const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
        turn.watchdog.pause()

        if (isQuestion) {
          const questions = [
            {
              id: mergedTc.toolCallId,
              header: 'Question',
              question: String(mergedTc.title || 'Choose an option'),
              options: opts.map((o) => ({ id: String(o.optionId), label: String(o.name || o.optionId).slice(0, 512) })),
              allowCustomAnswer: false,
            },
          ]
          turn.onItem?.({
            id: `request:${requestId}`,
            kind: 'request',
            requestId,
            requestKind: 'question',
            title: 'Question',
            detail: questions[0].question,
            questions,
            status: 'pending',
            at: Date.now(),
          })
          pendingUserRequests.set(requestId, {
            cardThreadId: key,
            resolve: (resp) => {
              turn.watchdog.resume()
              turn.watchdog.touch()
              const rawAns = resp?.answers?.[mergedTc.toolCallId]
              const chosen = Array.isArray(rawAns) ? rawAns[0] : rawAns
              const hit = opts.find((o) => o.optionId === chosen || o.name === chosen)
              state.respond(rpcId, {
                outcome: hit ? { outcome: 'selected', optionId: hit.optionId } : { outcome: 'cancelled' },
              })
            },
          })
          return
        }

        const cmd = extractCommandLine(mergedTc.rawInput, mergedTc.rawOutput)
        const approvalOptions = opts.map((o) => {
          const warnMeta = o._meta?.['agy.security.warning']
          const warning = warnMeta ? String(warnMeta.message || warnMeta.title || '').slice(0, 512) : undefined
          const decision =
            o.kind === 'allow_once'
              ? 'accept'
              : o.kind === 'allow_always'
                ? 'acceptForSession'
                : o.kind === 'reject_once' || o.kind === 'reject_always'
                  ? 'decline'
                  : 'cancel'
          return {
            id: String(o.optionId),
            label:
              o.kind === 'allow_once'
                ? 'Allow once'
                : o.kind === 'allow_always'
                  ? 'Allow for this thread'
                  : o.kind === 'reject_once'
                    ? 'Deny'
                    : String(o.name || o.optionId),
            decision,
            ...(warning ? { warning } : {}),
          }
        })

        turn.onItem?.({
          id: `request:${requestId}`,
          kind: 'request',
          requestId,
          requestKind: 'approval',
          toolCategory: kind,
          title: String(mergedTc.title || 'Approve action'),
          command: cmd,
          detail: cmd ? undefined : truncateHead(JSON.stringify(mergedTc.rawInput || {}, null, 2), 2000),
          options: approvalOptions.length
            ? approvalOptions
            : [
                { id: 'accept', label: 'Approve', decision: 'accept' },
                { id: 'decline', label: 'Decline', decision: 'decline' },
              ],
          status: 'pending',
          at: Date.now(),
        })

        pendingUserRequests.set(requestId, {
          cardThreadId: key,
          resolve: (resp) => {
            turn.watchdog.resume()
            turn.watchdog.touch()
            const dec = resp?.decision || 'decline'
            let hit = opts.find((o) => o.optionId === resp?.optionId)
            if (!hit) {
              if (dec === 'accept') hit = opts.find((o) => o.kind === 'allow_once') || opts.find((o) => o.kind === 'allow_always')
              else if (dec === 'acceptForSession') hit = opts.find((o) => o.kind === 'allow_always') || opts.find((o) => o.kind === 'allow_once')
              else if (dec === 'decline') hit = opts.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
            }
            state.respond(rpcId, {
              outcome: hit ? { outcome: 'selected', optionId: hit.optionId } : { outcome: 'cancelled' },
            })
          },
        })
        return
      }

      if (method === 'elicitation/create' || method === 'session/elicitation' || method === '_session/elicitation') {
        const isV1 = method !== 'elicitation/create'
        const questions = parseAcpQuestionsFromElicitation(params.requestedSchema || params.schema)
        if (!turn || !questions.length) {
          state.respond(rpcId, isV1 ? { action: { action: 'cancel' } } : { action: 'cancel' })
          return
        }
        const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
        turn.watchdog.pause()
        turn.onItem?.({
          id: `request:${requestId}`,
          kind: 'request',
          requestId,
          requestKind: 'question',
          title: questions[0]?.header || 'Question',
          detail: questions[0]?.question,
          questions,
          status: 'pending',
          at: Date.now(),
        })
        pendingUserRequests.set(requestId, {
          cardThreadId: key,
          resolve: (resp) => {
            turn.watchdog.resume()
            turn.watchdog.touch()
            if (resp?.cancelled || resp?.decision === 'cancel') {
              state.respond(rpcId, isV1 ? { action: { action: 'cancel' } } : { action: 'cancel' })
              return
            }
            const content = {}
            const props = (params.requestedSchema || params.schema)?.properties || {}
            for (const q of questions) {
              const val = resp?.answers?.[q.id]
              if (q.options?.length && props[`${q.id}_other`]) {
                const labels = new Set(q.options.map((o) => o.label))
                if (Array.isArray(val)) {
                  const listed = val.filter((v) => labels.has(v))
                  const custom = val.filter((v) => !labels.has(v))
                  if (listed.length) content[q.id] = listed
                  if (custom.length) content[`${q.id}_other`] = custom.join('\n')
                } else if (typeof val === 'string') {
                  if (labels.has(val)) content[q.id] = val
                  else content[`${q.id}_other`] = val
                }
              } else {
                content[q.id] = val
              }
            }
            state.respond(rpcId, isV1 ? { action: { action: 'accept', content } } : { action: 'accept', content })
          },
        })
        return
      }

      state.respondError(rpcId, -32601, `Unsupported client method: ${method}`)
    }

    const handleSessionUpdate = (update) => {
      if (!update || typeof update !== 'object') return
      const turn = state.activeTurn
      if (!turn) return
      turn.watchdog.touch()
      const kind = update.sessionUpdate

      if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
        state.configOptions = update.configOptions
        return
      }

      if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
        const txt = extractAcpText(update.content)
        if (!txt) return
        const id = `reason:${update.messageId || 'acp'}`
        if (kind === 'agent_thought') {
          turn.onItem?.({ id, kind: 'reasoning', title: 'Thinking', text: txt, streaming: false })
        } else {
          turn.deltaCoalescer.append(id, txt, { kind: 'reasoning' })
        }
        return
      }

      if (kind === 'agent_message_chunk' || kind === 'agent_message') {
        const txt = extractAcpText(update.content)
        if (!txt) return
        const id = `text:${update.messageId || 'acp'}`
        if (kind === 'agent_message') {
          turn.deltaCoalescer.flushAll()
          turn.finalText = txt
          turn.onItem?.({ id, kind: 'text', text: txt, streaming: false })
        } else {
          turn.text += txt
          turn.deltaCoalescer.append(id, txt, { kind: 'text' })
        }
        return
      }

      if (kind === 'plan' || kind === 'plan_update') {
        const entries = Array.isArray(update.entries) ? update.entries : Array.isArray(update.items) ? update.items : []
        const tasks = entries.map((e, i) => ({
          id: `plan-${i + 1}`,
          text: String(e.content || e.title || e.text || ''),
          status:
            e.status === 'completed' || e.status === 'done'
              ? 'completed'
              : e.status === 'in_progress' || e.status === 'inProgress' || e.status === 'running'
                ? 'running'
                : 'pending',
        }))
        if (tasks.length) {
          turn.onItem?.({ id: 'acp-plan', kind: 'plan', title: 'Tasks', tasks, at: Date.now() })
        }
        return
      }

      if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_call_content_chunk') {
        const tcId = String(update.toolCallId || update.id || '')
        if (!tcId) return
        const prev = state.trackedTools.get(tcId) || { toolCallId: tcId }
        const merged = {
          ...prev,
          ...(update.title !== undefined && update.title !== null ? { title: update.title } : {}),
          ...(update.kind !== undefined && update.kind !== null ? { kind: update.kind } : {}),
          ...(update.status !== undefined && update.status !== null ? { status: update.status } : {}),
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
          ...(update.locations !== undefined ? { locations: update.locations } : {}),
          ...(update.content !== undefined ? { content: update.content } : {}),
        }
        state.trackedTools.set(tcId, merged)

        // Antigravity quirk: intercept "Run update_steps" into a plan item!
        if (/update_steps/i.test(String(merged.title || '')) || state.updateStepsToolIds.has(tcId)) {
          state.updateStepsToolIds.add(tcId)
          const steps = merged.rawInput?.steps
          if (Array.isArray(steps)) {
            const tasks = steps.map((st, idx) => ({
              id: `step-${idx + 1}`,
              text: String(st.title || st.content || ''),
              status: st.status === 'done' || st.status === 'completed' ? 'completed' : st.status === 'in_progress' ? 'running' : 'pending',
            }))
            turn.onItem?.({ id: 'acp-plan', kind: 'plan', title: 'Tasks', tasks, at: Date.now() })
          }
          return
        }

        if (kind === 'tool_call_content_chunk') {
          const chunk = extractAcpText(update.content)
          if (chunk) {
            turn.onItem?.({ id: `tool:${tcId}`, kind: 'tool', category: classifyAcpToolKind(merged.kind, merged.title), name: String(merged.title || 'tool'), status: 'running', output: chunk }, 'append_output')
          }
          return
        }

        const cat = classifyAcpToolKind(merged.kind, merged.title)
        const rawStatus = String(merged.status || 'pending').toLowerCase()
        const exitCode = extractExitCode(merged.rawOutput)
        // Antigravity quirk: execute commands with non-zero exitCode still report status="completed"!
        let normStatus =
          rawStatus === 'in_progress' || rawStatus === 'inprogress'
            ? 'running'
            : rawStatus === 'completed'
              ? 'completed'
              : rawStatus === 'failed' || rawStatus === 'cancelled'
                ? 'failed'
                : 'pending'
        if (cat === 'command' && normStatus === 'completed' && typeof exitCode === 'number' && exitCode !== 0) {
          normStatus = 'failed'
        }

        const locPath = merged.locations?.[0]?.path || merged.rawInput?.TargetFile || merged.rawInput?.Path || merged.rawInput?.path
        if (cat === 'edit' && locPath) {
          const fp = String(locPath)
          if (!turn.changedFiles.has(fp)) {
            turn.changedFiles.add(fp)
            turn.onFileChange?.(fp)
          }
          const patch = buildSnippetPatch(merged.rawInput, fp)
          const stats = patch ? countPatchStats(patch) : undefined
          turn.onItem?.({
            id: `fc:${tcId}`,
            kind: 'fileChange',
            path: fp,
            operation: merged.kind === 'delete' ? 'delete' : 'edit',
            ...(patch ? { patch, additions: stats.additions, deletions: stats.deletions } : {}),
            status: normStatus,
            at: Date.now(),
          })
          return
        }

        const cmd = extractCommandLine(merged.rawInput, merged.rawOutput)
        const out = extractCombinedOutput(merged.rawOutput, merged.content)
        turn.onItem?.({
          id: `tool:${tcId}`,
          kind: 'tool',
          category: cat,
          name: String(merged.title || merged.kind || 'tool'),
          title: String(merged.title || merged.kind || 'tool'),
          input: cmd ? truncateHead(cmd, 4000) : locPath ? String(locPath) : undefined,
          output: out ? truncateTail(out, 8000) : undefined,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(locPath ? { filePath: String(locPath) } : {}),
          status: normStatus,
          at: Date.now(),
        })
        return
      }

      if (kind === 'usage_update') {
        const used = typeof update.used === 'number' ? update.used : undefined
        const size = typeof update.size === 'number' ? update.size : undefined
        if (used !== undefined || size !== undefined) {
          turn.usage = { ...turn.usage, ...(used !== undefined ? { inputTokens: used } : {}), ...(size !== undefined ? { contextWindow: size } : {}) }
          turn.onUsage?.(turn.usage, turn.model || undefined)
        }
        return
      }

      if (kind === 'compaction_update') {
        turn.onItem?.({
          id: `compact:${update.compactionId || 'acp'}`,
          kind: 'notice',
          noticeKind: 'compaction',
          title: update.status === 'completed' ? 'Context compacted' : 'Compacting context…',
          status: update.status === 'completed' ? 'completed' : 'running',
          at: Date.now(),
        })
        return
      }

      if (kind === 'notice') {
        turn.onItem?.({
          id: `notice:${Date.now()}`,
          kind: 'notice',
          noticeKind: update.severity === 'warning' || update.severity === 'error' ? 'warning' : 'info',
          title: String(update.title || 'Notice'),
          detail: update.description ? String(update.description) : undefined,
          at: Date.now(),
        })
        return
      }

      if (kind === 'state_update' && update.state === 'idle' && state.v2) {
        turn.resolveIdle?.(update)
      }
    }

    state.rl = readline.createInterface({ input: proc.stdout })
    state.rl.on('line', (rawLine) => {
      const line = rawLine.trim()
      if (!line) return
      if (line.startsWith(AUTH_STDOUT_PREFIX)) {
        closeSession(key, 'Antigravity CLI requires sign-in. Run `agy acp --login` in your terminal first.')
        return
      }
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        state.logger.write('stderr', `[non-json stdout] ${line.slice(0, 300)}`)
        return
      }
      if (msg.id !== undefined && !msg.method) {
        const w = state.pendingRpc.get(msg.id)
        if (!w) return
        clearTimeout(w.timer)
        state.pendingRpc.delete(msg.id)
        if (msg.error) w.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else w.resolve(msg.result)
        return
      }
      if (msg.id !== undefined && msg.method) {
        handleServerRequest(msg)
        return
      }
      if (msg.method === 'session/update') {
        if (msg.params?._meta?.isReplay === true) return
        state.logger.write('in', msg)
        handleSessionUpdate(msg.params?.update || msg.params)
      }
    })

    let terminated = false
    const onTerm = (reason) => {
      if (terminated) return
      terminated = true
      void stderrTail.awaitDrained().then(() => closeSession(key, reason))
    }
    proc.on('exit', (code, sig) => onTerm(`ACP process exited (${sig || code})`))
    proc.on('error', (err) => onTerm(err.message))
    proc.stdout.on('end', () => {
      const t = setTimeout(() => onTerm('ACP output stream closed unexpectedly'), EXIT_STATUS_GRACE_MS)
      t.unref?.()
    })

    // Dual-shape ACP initialize (never trust protocolVersion alone; v2 is indicated by `'info' in res`)
    const initRes = await state.rpc(
      'initialize',
      {
        protocolVersion: 2,
        info: { name: 'codeboard', title: 'Codeboard', version: '0.4.0' },
        clientInfo: { name: 'codeboard', title: 'Codeboard', version: '0.4.0' },
        capabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
      },
      INIT_TIMEOUT_MS,
    )
    state.v2 = Boolean(initRes && typeof initRes === 'object' && 'info' in initRes)
    const info = state.v2 ? initRes.info : initRes?.agentInfo
    const caps = state.v2 ? initRes.capabilities : initRes?.agentCapabilities
    const parsedVer = parseSemver(info?.version || '')
    state.version = parsedVer?.raw || String(info?.version || '')
    state.supportsMidTurnSteer = parsedVer ? gteSemver(parsedVer, PINNED_VERSIONS.antigravitySteerMin) : false
    state.supportsFullModels = parsedVer ? gteSemver(parsedVer, PINNED_VERSIONS.antigravityFullModelsMin) : false
    state.geminiPromptUsage = state.supportsMidTurnSteer
    state.supportsFork = Boolean(caps?.sessionCapabilities?.fork != null || caps?.session?.fork != null)

    sessions.set(key, state)
    return state
  }

  function mcpServersForAcp(mcpConfig) {
    const out = []
    if (mcpConfig?.url && mcpConfig?.token) {
      out.push({
        type: 'http',
        name: 'codeboard',
        url: mcpConfig.url,
        headers: [{ name: 'Authorization', value: `Bearer ${mcpConfig.token}` }],
      })
    }
    // ACP stdio servers carry no `type` and take env as name/value pairs.
    for (const extra of mcpConfig?.extraServers || []) {
      out.push({
        name: extra.name,
        command: extra.command,
        args: extra.args || [],
        env: Object.entries(extra.env || {}).map(([name, value]) => ({ name, value: String(value) })),
      })
    }
    return out
  }

  async function ensureAcpSession(state, { sessionId, cwd, mcpConfig }) {
    if (state.acpSessionId && (!sessionId || state.acpSessionId === sessionId)) return state.acpSessionId
    const mcpServers = mcpServersForAcp(mcpConfig)
    if (sessionId) {
      try {
        // Prefer session/resume over session/load so tool calls aren't replayed (AntigravityAcpSupport quirk)
        const res = await state.rpc('session/resume', { sessionId, cwd, mcpServers })
        state.acpSessionId = res?.sessionId || sessionId
        if (Array.isArray(res?.configOptions)) state.configOptions = res.configOptions
        return state.acpSessionId
      } catch {
        // Fall back to fresh session if resume isn't available for this id
      }
    }
    const created = await state.rpc('session/new', { cwd, mcpServers })
    state.acpSessionId = created?.sessionId || ''
    if (!state.acpSessionId) throw new Error('ACP agent did not return a sessionId')
    if (Array.isArray(created?.configOptions)) state.configOptions = created.configOptions
    return state.acpSessionId
  }

  async function applySelection(state, { model, effort }) {
    if (model && model.trim() && model.trim() !== 'default') {
      try {
        await state.rpc('session/set_config_option', {
          sessionId: state.acpSessionId,
          configId: 'model',
          value: model.trim(),
        })
      } catch {
        /* ignore if model already active or unlisted */
      }
    }
    if (effort && effort.trim()) {
      const thoughtOpt = state.configOptions.find((o) => o.category === 'thought_level' || o.id === 'thought_level')
      if (thoughtOpt) {
        try {
          await state.rpc('session/set_config_option', {
            sessionId: state.acpSessionId,
            configId: thoughtOpt.id || 'thought_level',
            value: effort.trim(),
          })
        } catch {
          /* ignore unsupported effort */
        }
      }
    }
  }

  function respondRequest(requestId, response) {
    const entry = pendingUserRequests.get(requestId)
    if (!entry) return false
    pendingUserRequests.delete(requestId)
    entry.resolve(response)
    return true
  }

  return {
    respondRequest,

    async runTurn({
      message,
      planDir,
      cardThreadId,
      sessionId,
      model,
      effort,
      readOnly,
      command,
      mcpConfig,
      onItem,
      onUsage,
      onDelta,
      onFileChange,
      signal,
    }) {
      const key = cardThreadId || sessionId || 'acp-default'
      const cwd = validCwd(planDir)
      const logger = createThreadLogger(planDir, key, providerId)

      let state = sessions.get(key)
      if (!state || state.cwd !== cwd) {
        if (state) closeSession(key, 'Workspace changed')
        state = await spawnSessionProcess(key, { command, cwd, logger })
      } else {
        state.logger = logger
      }

      // Version difference: >=1.5.0 steers mid-turn directly; 1.4.x queues until active turn finishes!
      if (state.activeTurn && !state.supportsMidTurnSteer) {
        await new Promise((resolve) => state.promptQueue.push(resolve))
      }

      const acpSessionId = await ensureAcpSession(state, { sessionId, cwd, mcpConfig })
      await applySelection(state, { model, effort })

      const deltaCoalescer = createDeltaCoalescer((k, { delta, meta }) => {
        if (meta.kind === 'reasoning') {
          onItem?.({ id: k, kind: 'reasoning', title: 'Thinking', text: delta, streaming: true }, 'append_text')
        } else {
          onItem?.({ id: k, kind: 'text', text: delta, streaming: true }, 'append_text')
          onDelta?.(delta)
        }
      }, 50)

      return new Promise((resolve, reject) => {
        const watchdog = createTurnWatchdog({
          onTimeout: (err) => {
            logger.write('lifecycle', { event: 'watchdog_timeout', error: err.message })
            closeSession(key, err.message)
          },
        })

        const turnState = {
          text: '',
          finalText: '',
          model: model || '',
          readOnly: Boolean(readOnly),
          usage: {},
          changedFiles: new Set(),
          watchdog,
          deltaCoalescer,
          onItem,
          onUsage,
          onDelta,
          onFileChange,
          resolve,
          reject,
          resolveIdle: null,
          cleanup() {
            watchdog.stop()
            deltaCoalescer.dispose()
          },
        }
        state.activeTurn = turnState

        const onAbort = () => {
          try {
            state.notify('session/cancel', { sessionId: acpSessionId })
          } catch {
            /* ignore */
          }
          const e = new Error('Interrupted')
          e.code = 'ABORTED'
          turnState.cleanup()
          state.activeTurn = null
          reject(e)
          state.promptQueue.shift()?.()
        }
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        const promptPromise = state.rpc('session/prompt', {
          sessionId: acpSessionId,
          prompt: [{ type: 'text', text: message }],
        })

        const finishPrompt = (res) => {
          deltaCoalescer.flushAll()
          turnState.cleanup()
          state.activeTurn = null
          const nextQueued = state.promptQueue.shift()
          if (nextQueued) nextQueued()

          if (res?.stopReason === 'cancelled') {
            const e = new Error('Interrupted')
            e.code = 'ABORTED'
            reject(e)
            return
          }
          if (res?.stopReason === 'refusal' || res?.error) {
            reject(new Error(res?.error?.message || 'Antigravity refused or failed the request.'))
            return
          }
          // 1.5+ quirk: PromptResponse.usage.inputTokens excludes cachedReadTokens
          if (res?.usage) {
            const rawIn = Number(res.usage.inputTokens || 0)
            const cached = Number(res.usage.cachedReadTokens || 0)
            turnState.usage = {
              ...turnState.usage,
              inputTokens: state.geminiPromptUsage ? rawIn + cached : rawIn,
              cachedInputTokens: cached || undefined,
              outputTokens: typeof res.usage.outputTokens === 'number' ? res.usage.outputTokens : turnState.usage.outputTokens,
              reasoningTokens: typeof res.usage.thoughtTokens === 'number' ? res.usage.thoughtTokens : turnState.usage.reasoningTokens,
            }
          }
          resolve({
            text: (turnState.finalText || turnState.text).trim(),
            sessionId: acpSessionId,
            changedFiles: [...turnState.changedFiles],
            usage: turnState.usage,
            model: turnState.model || undefined,
          })
        }

        promptPromise
          .then((res) => {
            if (state.v2 && !res?.stopReason) {
              // ACP v2 resolves session/prompt immediately and signals idle via state_update
              turnState.resolveIdle = finishPrompt
            } else {
              finishPrompt(res)
            }
          })
          .catch((err) => {
            if (state.activeTurn === turnState) {
              turnState.cleanup()
              state.activeTurn = null
              reject(err)
              state.promptQueue.shift()?.()
            }
          })
      })
    },

    async fork({ sessionId, planDir, cardThreadId, command, mcpConfig }) {
      if (!sessionId) throw new Error('Cannot fork ACP session without a sessionId')
      const key = cardThreadId || 'acp-fork-' + crypto.randomUUID().slice(0, 6)
      const cwd = validCwd(planDir)
      const logger = createThreadLogger(planDir, key, providerId)
      const state = await spawnSessionProcess(key, { command, cwd, logger })
      if (!state.supportsFork) {
        closeSession(key, 'Fork unsupported by this ACP server')
        throw new Error('This ACP agent does not advertise session/fork support.')
      }
      const res = await state.rpc('session/fork', {
        sessionId,
        cwd,
        mcpServers: mcpServersForAcp(mcpConfig),
      })
      const newId = res?.sessionId
      if (!newId) throw new Error('ACP session/fork did not return a sessionId')
      state.acpSessionId = newId
      return { sessionId: newId }
    },

    close() {
      for (const key of [...sessions.keys()]) {
        closeSession(key, 'Codeboard closing')
      }
    },
  }
}

module.exports = { createAcpRuntime, parseAcpQuestionsFromElicitation }
