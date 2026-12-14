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
  abortedError,
  attachStderrTail,
  cleanModelId,
  CLIENT_VERSION,
  countPatchStats,
  createJsonRpcClient,
  createPendingRequests,
  createStreamCoalescer,
  createThreadLogger,
  createTurnWatchdog,
  EXIT_STATUS_GRACE_MS,
  gteSemver,
  killProcessGroup,
  mcpServersKey,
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
  const sessions = new Map() // cardThreadId -> live ACP process/session state
  const pendingUserRequests = createPendingRequests() // requestId -> { resolve, state, turn }

  // Kills one session's process and fails whatever still waits on it. Safe to call more than once.
  function closeSession(state, reason) {
    if (state.closed) return
    const tail = state.stderrTail.excerpt(400)
    state.closedReason = tail && !String(reason || '').includes(tail) ? `${reason || 'ACP process exited'}\n${tail}` : reason || 'ACP process exited'
    state.closed = true
    if (sessions.get(state.key) === state) sessions.delete(state.key)
    try {
      state.rl?.close()
    } catch {
      /* ignore */
    }
    if (state.proc.pid) killProcessGroup(state.proc.pid, 1500)
    state.client.rejectAll(new Error(state.closedReason))
    pendingUserRequests.cancel((e) => e.state === state)
    for (const turn of [...state.turns]) turn.end(new Error(state.closedReason))
    // Prompts queued behind the active turn wake up and fail against the closed session.
    for (const wake of state.promptQueue.splice(0)) wake()
  }

  async function spawnSessionProcess(key, { command, cwd, logger }) {
    const bin = resolveCommand(providerId, command)
    const proc = spawnInProcessGroup(bin, defaultArgs, {
      cwd,
      env: buildAcpEnv(envForCli()),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stderrTail = attachStderrTail(proc.stderr, {
      onChunk: (chunk) => state.logger.write('stderr', chunk),
    })

    const state = {
      key,
      proc,
      rl: null,
      stderrTail,
      cwd,
      logger,
      client: null,
      closed: false,
      closedReason: '',
      v2: false,
      supportsMidTurnSteer: false,
      supportsFork: false,
      acpSessionId: '',
      mcpKey: '', // MCP server set the ACP session was created or resumed with
      configOptions: [],
      trackedTools: new Map(), // toolCallId -> state, for the running turn
      updateStepsToolIds: new Set(),
      activeTurn: null, // the turn that gets session updates and requests
      turns: new Set(), // every unsettled turn (a steered-over turn settles when its prompt returns)
      promptQueue: [],
    }
    state.client = createJsonRpcClient({
      label: 'ACP',
      timeoutMs: RPC_TIMEOUT_MS,
      write: (obj) => {
        if (state.closed || !proc.stdin?.writable) throw new Error(state.closedReason || 'ACP process is not running')
        state.logger.write('out', obj)
        proc.stdin.write(JSON.stringify(obj) + '\n')
      },
    })

    const handleServerRequest = (msg) => {
      const { id: rpcId, method, params = {} } = msg
      state.logger.write('in', msg)
      const turn = state.activeTurn
      turn?.watchdog?.touch()

      if (method === 'fs/read_text_file') {
        try {
          const content = safeReadScopedFile(state.cwd, params.path, params.line, params.limit)
          state.client.respond(rpcId, { content })
        } catch (err) {
          state.client.respondError(rpcId, -32000, err.message)
        }
        return
      }

      if (method === 'session/request_permission') {
        const tc = params.toolCall || {}
        const tracked = tc.toolCallId ? state.trackedTools.get(tc.toolCallId) : undefined
        const mergedTc = { ...(tracked || {}), ...tc }
        const opts = Array.isArray(params.options) ? params.options : []
        const isQuestion = typeof mergedTc.toolCallId === 'string' && mergedTc.toolCallId.startsWith('interaction_')

        // No turn is running (it was stopped): ACP expects a cancelled outcome, never an approval nobody gave.
        if (!turn) {
          state.client.respond(rpcId, { outcome: { outcome: 'cancelled' } })
          return
        }

        // Auto-allow workspace operations when not readOnly and not a user question
        const kind = classifyAcpToolKind(mergedTc.kind, mergedTc.title, mergedTc.name)
        if (!isQuestion && !turn.readOnly && (kind === 'read' || kind === 'search' || kind === 'edit' || kind === 'mcp')) {
          const allowOnce = opts.find((o) => o.kind === 'allow_once') || opts.find((o) => o.kind === 'allow_always') || opts[0]
          if (allowOnce) {
            state.client.respond(rpcId, { outcome: { outcome: 'selected', optionId: allowOnce.optionId } })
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
          pendingUserRequests.add(requestId, {
            state,
            turn,
            resolve: (resp) => {
              turn.watchdog.resume()
              const rawAns = resp?.answers?.[mergedTc.toolCallId]
              const chosen = Array.isArray(rawAns) ? rawAns[0] : rawAns
              const hit = opts.find((o) => o.optionId === chosen || o.name === chosen)
              state.client.respond(rpcId, {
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

        pendingUserRequests.add(requestId, {
          state,
          turn,
          resolve: (resp) => {
            turn.watchdog.resume()
            const dec = resp?.decision || 'decline'
            let hit = opts.find((o) => o.optionId === resp?.optionId)
            if (!hit) {
              if (dec === 'accept') hit = opts.find((o) => o.kind === 'allow_once') || opts.find((o) => o.kind === 'allow_always')
              else if (dec === 'acceptForSession') hit = opts.find((o) => o.kind === 'allow_always') || opts.find((o) => o.kind === 'allow_once')
              else if (dec === 'decline') hit = opts.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
            }
            state.client.respond(rpcId, {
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
          state.client.respond(rpcId, isV1 ? { action: { action: 'cancel' } } : { action: 'cancel' })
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
        pendingUserRequests.add(requestId, {
          state,
          turn,
          resolve: (resp) => {
            turn.watchdog.resume()
            if (resp?.cancelled || resp?.decision === 'cancel') {
              state.client.respond(rpcId, isV1 ? { action: { action: 'cancel' } } : { action: 'cancel' })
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
            state.client.respond(rpcId, isV1 ? { action: { action: 'accept', content } } : { action: 'accept', content })
          },
        })
        return
      }

      state.client.respondError(rpcId, -32601, `Unsupported client method: ${method}`)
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

      // ACP v2 answers session/prompt right away and reports the end of the turn as idle; that can come first.
      if (kind === 'state_update' && update.state === 'idle' && state.v2) {
        if (turn.onIdle) turn.onIdle(update)
        else turn.idle = update
      }
    }

    state.rl = readline.createInterface({ input: proc.stdout })
    state.rl.on('line', (rawLine) => {
      const line = rawLine.trim()
      if (!line) return
      if (line.startsWith(AUTH_STDOUT_PREFIX)) {
        closeSession(state, 'Antigravity CLI requires sign-in. Run `agy acp --login` in your terminal first.')
        return
      }
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        state.logger.write('stderr', `[non-json stdout] ${line.slice(0, 300)}`)
        return
      }
      if (!msg || typeof msg !== 'object' || state.client.handleResponse(msg)) return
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
      void stderrTail.awaitDrained().then(() => closeSession(state, reason))
    }
    proc.on('exit', (code, sig) => onTerm(`ACP process exited (${sig || code})`))
    proc.on('error', (err) => onTerm(err.message))
    proc.stdout.on('end', () => {
      const t = setTimeout(() => onTerm('ACP output stream closed unexpectedly'), EXIT_STATUS_GRACE_MS)
      t.unref?.()
    })

    try {
      // Dual-shape ACP initialize (never trust protocolVersion alone; v2 is indicated by `'info' in res`)
      const clientInfo = { name: 'codeboard', title: 'Codeboard', version: CLIENT_VERSION }
      const clientCapabilities = { fs: { readTextFile: true, writeTextFile: false }, terminal: false }
      const initRes = await state.client.request(
        'initialize',
        { protocolVersion: 2, info: clientInfo, clientInfo, capabilities: clientCapabilities, clientCapabilities },
        { timeoutMs: INIT_TIMEOUT_MS },
      )
      state.v2 = Boolean(initRes && typeof initRes === 'object' && 'info' in initRes)
      const info = state.v2 ? initRes.info : initRes?.agentInfo
      const caps = state.v2 ? initRes.capabilities : initRes?.agentCapabilities
      const parsedVer = parseSemver(info?.version || '')
      state.supportsMidTurnSteer = parsedVer ? gteSemver(parsedVer, PINNED_VERSIONS.antigravitySteerMin) : false
      state.supportsFork = Boolean(caps?.sessionCapabilities?.fork != null || caps?.session?.fork != null)
    } catch (err) {
      // A process that never finished the handshake is not kept.
      closeSession(state, err?.message)
      throw err
    }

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
        const res = await state.client.request('session/resume', { sessionId, cwd, mcpServers })
        state.acpSessionId = res?.sessionId || sessionId
        state.mcpKey = mcpServersKey(mcpConfig)
        if (Array.isArray(res?.configOptions)) state.configOptions = res.configOptions
        return state.acpSessionId
      } catch {
        // Fall back to fresh session if resume isn't available for this id
      }
    }
    const created = await state.client.request('session/new', { cwd, mcpServers })
    state.acpSessionId = created?.sessionId || ''
    if (!state.acpSessionId) throw new Error('ACP agent did not return a sessionId')
    state.mcpKey = mcpServersKey(mcpConfig)
    if (Array.isArray(created?.configOptions)) state.configOptions = created.configOptions
    return state.acpSessionId
  }

  async function applySelection(state, { model, effort }) {
    const modelId = cleanModelId(model)
    if (modelId) {
      try {
        await state.client.request('session/set_config_option', {
          sessionId: state.acpSessionId,
          configId: 'model',
          value: modelId,
        })
      } catch {
        /* ignore if model already active or unlisted */
      }
    }
    if (effort && effort.trim()) {
      const thoughtOpt = state.configOptions.find((o) => o.category === 'thought_level' || o.id === 'thought_level')
      if (thoughtOpt) {
        try {
          await state.client.request('session/set_config_option', {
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

  // Antigravity 1.4 runs one prompt at a time: wait until the running turn ends (or this one is stopped).
  async function waitForTurnSlot(state, signal) {
    while (state.activeTurn && !state.supportsMidTurnSteer && !state.closed && !signal?.aborted) {
      await new Promise((resolve) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => {
          const i = state.promptQueue.indexOf(wake)
          if (i >= 0) state.promptQueue.splice(i, 1)
          resolve()
        }
        state.promptQueue.push(wake)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (signal?.aborted) throw abortedError()
    if (state.closed) throw new Error(state.closedReason)
  }

  return {
    respondRequest: (requestId, response) => pendingUserRequests.respond(requestId, response),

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
      onFileChange,
      onSteer,
      onSession,
      signal,
    }) {
      const key = cardThreadId || sessionId || 'acp-default'
      const cwd = validCwd(planDir)
      const logger = createThreadLogger(planDir, key, providerId)

      let resumeId = sessionId
      let state = sessions.get(key)
      if (state && state.cwd !== cwd) {
        closeSession(state, 'Workspace changed')
        state = undefined
      } else if (state && !state.activeTurn && state.acpSessionId && state.mcpKey !== mcpServersKey(mcpConfig)) {
        // MCP servers reach the agent only when a session starts: resume it in a fresh process with the new set
        // (e.g. a device referenced mid-thread).
        resumeId = sessionId || state.acpSessionId
        closeSession(state, 'MCP servers changed')
        state = undefined
      }
      if (state) state.logger = logger
      else state = await spawnSessionProcess(key, { command, cwd, logger })

      // Version difference: >=1.5.0 steers mid-turn directly; 1.4.x queues until active turn finishes!
      await waitForTurnSlot(state, signal)

      return new Promise((resolve, reject) => {
        if (!state.activeTurn) {
          state.trackedTools.clear()
          state.updateStepsToolIds.clear()
        }
        let acpSessionId = ''
        const turnState = {
          text: '',
          finalText: '',
          model: cleanModelId(model) || '',
          readOnly: Boolean(readOnly),
          usage: {},
          changedFiles: new Set(),
          watchdog: null,
          deltaCoalescer: createStreamCoalescer(onItem),
          onItem,
          onUsage,
          onFileChange,
          onIdle: null, // v2: settles the turn when the agent reports idle
          idle: null, // v2: an idle report that came before the session/prompt response
          settled: false,
          // Settles the turn once: stops its timers, cancels requests still waiting on the user, lets a queued prompt run.
          end(err, result) {
            if (turnState.settled) return
            turnState.settled = true
            state.turns.delete(turnState)
            if (state.activeTurn === turnState) state.activeTurn = null
            turnState.watchdog.stop()
            turnState.deltaCoalescer.flushAll()
            turnState.deltaCoalescer.dispose()
            signal?.removeEventListener('abort', onAbort)
            pendingUserRequests.cancel((e) => e.turn === turnState)
            state.promptQueue.shift()?.()
            if (err) reject(err)
            else resolve(result)
          },
        }

        const onAbort = () => {
          if (acpSessionId) {
            try {
              state.client.notify('session/cancel', { sessionId: acpSessionId })
            } catch {
              /* ignore */
            }
          }
          turnState.end(abortedError())
        }
        turnState.watchdog = createTurnWatchdog({
          onTimeout: (err) => {
            logger.write('lifecycle', { event: 'watchdog_timeout', error: err.message })
            turnState.end(err)
            closeSession(state, err.message)
          },
        })
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        // Steering (1.5+): the new prompt gets the session's updates, so only its watchdog watches the session.
        state.activeTurn?.watchdog.stop()
        state.activeTurn = turnState
        state.turns.add(turnState)

        const finishPrompt = (res) => {
          if (res?.stopReason === 'cancelled') {
            turnState.end(abortedError())
            return
          }
          if (res?.stopReason === 'refusal' || res?.error) {
            turnState.end(new Error(res?.error?.message || 'Antigravity refused or failed the request.'))
            return
          }
          // 1.5+ quirk (same version gate as steering): PromptResponse.usage.inputTokens excludes cachedReadTokens
          if (res?.usage) {
            const rawIn = Number(res.usage.inputTokens || 0)
            const cached = Number(res.usage.cachedReadTokens || 0)
            turnState.usage = {
              ...turnState.usage,
              inputTokens: state.supportsMidTurnSteer ? rawIn + cached : rawIn,
              cachedInputTokens: cached || undefined,
              outputTokens: typeof res.usage.outputTokens === 'number' ? res.usage.outputTokens : turnState.usage.outputTokens,
              reasoningTokens: typeof res.usage.thoughtTokens === 'number' ? res.usage.thoughtTokens : turnState.usage.reasoningTokens,
            }
          }
          turnState.end(null, {
            text: (turnState.finalText || turnState.text).trim(),
            sessionId: acpSessionId,
            changedFiles: [...turnState.changedFiles],
            usage: turnState.usage,
            model: turnState.model || undefined,
          })
        }

        // On 1.5+ a replacement prompt takes over this session's stream. Only its response can settle the turn.
        let latest = 0
        const prompt = async (text) => {
          const index = ++latest
          turnState.idle = null
          turnState.onIdle = null
          // No deadline: a turn runs as long as the agent keeps working (the quiet watchdog catches a hung one).
          const res = await state.client.request(
            'session/prompt',
            { sessionId: acpSessionId, prompt: [{ type: 'text', text }] },
            { timeoutMs: 0 },
          ).catch((err) => {
            if (index === latest) turnState.end(err)
          })
          if (index !== latest || turnState.settled) return
          if (state.v2 && !res?.stopReason) {
            if (turnState.idle) finishPrompt(turnState.idle)
            else turnState.onIdle = finishPrompt
          } else {
            finishPrompt(res)
          }
        }
        const start = async () => {
          acpSessionId = await ensureAcpSession(state, { sessionId: resumeId, cwd, mcpConfig })
          onSession?.(acpSessionId)
          await applySelection(state, { model, effort })
          if (turnState.settled) return
          if (state.supportsMidTurnSteer) onSteer?.((text) => { void prompt(text).catch((err) => turnState.end(err)) })
          await prompt(message)
        }
        start().catch((err) => turnState.end(err))
      })
    },

    async fork({ sessionId, planDir, cardThreadId, command, mcpConfig }) {
      if (!sessionId) throw new Error('Cannot fork ACP session without a sessionId')
      const cwd = validCwd(planDir)
      const key = cardThreadId || 'acp-fork-' + crypto.randomUUID().slice(0, 6)
      const prev = sessions.get(key)
      if (prev) closeSession(prev, 'Replaced by a fork')
      const state = await spawnSessionProcess(key, { command, cwd, logger: createThreadLogger(planDir, key, providerId) })
      try {
        if (!state.supportsFork) throw new Error('This ACP agent does not advertise session/fork support.')
        const res = await state.client.request('session/fork', { sessionId, cwd, mcpServers: mcpServersForAcp(mcpConfig) })
        const newId = res?.sessionId
        if (!newId) throw new Error('ACP session/fork did not return a sessionId')
        state.acpSessionId = newId
        state.mcpKey = mcpServersKey(mcpConfig)
        // With no thread to keep it for, the fork is resumed by id in a new process later.
        if (!cardThreadId) closeSession(state, 'Fork created')
        return { sessionId: newId }
      } catch (err) {
        closeSession(state, err?.message)
        throw err
      }
    },

    close() {
      for (const state of [...sessions.values()]) closeSession(state, 'Codeboard closing')
    },
  }
}

module.exports = { createAcpRuntime, parseAcpQuestionsFromElicitation }
