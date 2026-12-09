// Codex adapter using `codex app-server` JSON-RPC 2.0 over stdio.
// Mirrors T3 Code's CodexAdapterV2 + effect-codex-app-server:
// - items starting/completing + deltas (text, reasoning, command output, plan)
// - turn/plan/updated -> plan tasks, fileChange unified patches with +/- stats
// - thread/tokenUsage/updated baseline delta tracking
// - server-initiated approval & requestUserInput requests + serverRequest/resolved
// - native thread/fork({ lastTurnId }) with auto-unarchive
// - process-group cleanup, always-drained stderr tail, 250ms exit grace, NDJSON logging, quiet watchdog.
const crypto = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const {
  attachStderrTail,
  countPatchStats,
  createDeltaCoalescer,
  createThreadLogger,
  createTurnWatchdog,
  EXIT_STATUS_GRACE_MS,
  killProcessGroup,
  spawnInProcessGroup,
  truncateHead,
  truncateTail,
  validCwd,
} = require('./runtime-utils.cjs')

const INITIALIZE_TIMEOUT_MS = 30_000
const RPC_DEADLINE_MS = 120_000

function expandCodexEnv(env) {
  const next = { ...env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codeboard' }
  if (typeof next.CODEX_HOME === 'string' && next.CODEX_HOME.startsWith('~')) {
    next.CODEX_HOME = path.join(os.homedir(), next.CODEX_HOME.slice(1))
  }
  return next
}

function formatCodexFileChangePatch(ch) {
  if (!ch || typeof ch !== 'object') return ''
  if (typeof ch.diff === 'string' && ch.diff.trim()) return ch.diff
  if (typeof ch.patch === 'string' && ch.patch.trim()) return ch.patch
  const p = String(ch.path || 'file')
  const kind = String(ch.kind || ch.operation || 'edit').toLowerCase()
  if (typeof ch.content === 'string') {
    const lines = ch.content.split(/\r?\n/)
    const prefix = kind === 'delete' ? '-' : '+'
    return [
      `--- ${kind === 'add' ? '/dev/null' : `a/${p}`}`,
      `+++ ${kind === 'delete' ? '/dev/null' : `b/${p}`}`,
      `@@ -1,${kind === 'add' ? 0 : lines.length} +1,${kind === 'delete' ? 0 : lines.length} @@`,
      ...lines.map((l) => prefix + l),
    ].join('\n')
  }
  return ''
}

// ─── MCP elicitation answers (ported from T3 Code's CodexMcpElicitation.ts) ───
function persistenceDecision(value) {
  const v = String(value || '').toLowerCase()
  if (v.includes('session')) return 'acceptForSession'
  if (/always|permanent|forever|persistent/.test(v)) return 'acceptAlways'
  return null
}
function elicitationFieldOptions(field) {
  if (Array.isArray(field?.oneOf)) return field.oneOf.map((o) => ({ value: String(o.const), label: o.title }))
  return (Array.isArray(field?.enum) ? field.enum : []).map((value, i) => ({ value: String(value), label: field.enumNames?.[i] }))
}
function isPersistenceField(key, field) {
  return persistenceDecision(key) !== null || key.toLowerCase() === 'persist' || persistenceDecision(field?.title) !== null || persistenceDecision(field?.description) !== null
}
/** Codex's response to an MCP elicitation for a decision: accept | acceptForSession | acceptAlways | decline | cancel. */
function mcpElicitationResponse(params, decision) {
  if (decision === 'decline' || decision === 'cancel') return { action: decision }
  if (params?.mode === 'url') return { action: 'cancel' }
  const persist = decision === 'acceptForSession' ? 'session' : decision === 'acceptAlways' ? 'always' : undefined
  const form = params?.requestedSchema && typeof params.requestedSchema === 'object' ? params.requestedSchema : undefined
  const content = {}
  for (const [key, field] of Object.entries(form?.properties || {})) {
    const options = elicitationFieldOptions(field)
    const chosen = options.find((o) =>
      persist
        ? persistenceDecision(o.value) === decision
        : /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(o.value.trim()) && persistenceDecision(o.value) === null,
    )
    if (chosen) content[key] = chosen.value
    else if (field?.type === 'boolean' && isPersistenceField(key, field)) content[key] = decision === 'acceptAlways'
    else if (field?.default !== undefined && field?.default !== null) content[key] = field.default
  }
  if (Array.isArray(form?.required) && form.required.some((k) => !Object.hasOwn(content, k))) return { action: 'cancel' }
  return { action: 'accept', ...(persist ? { _meta: { persist } } : {}), ...(form ? { content } : {}) }
}

function createCodexAppServerRuntime({ resolveCommand, envForCli }) {
  let proc = null
  let rl = null
  let stderrTail = null
  let initialized = null
  let nextRpcId = 1
  const pendingRpc = new Map() // rpcId -> { resolve, reject, timer }
  const activeTurns = new Map() // codexThreadId -> turn state
  const loadedThreads = new Set()
  // MCP server set each loaded thread was started or resumed with; a change (e.g. a device referenced mid-thread) re-resumes it.
  const threadMcpKeys = new Map()
  const usageBaselines = new Map() // codexThreadId -> cumulative totals
  const pendingUserRequests = new Map() // requestId -> { resolve, rpcId, method, codexThreadId }

  function resetProcess(reason) {
    const pid = proc?.pid
    if (rl) {
      try {
        rl.close()
      } catch {
        /* ignore */
      }
      rl = null
    }
    if (pid) killProcessGroup(pid, 1500)
    proc = null
    initialized = null
    loadedThreads.clear()
    threadMcpKeys.clear()

    const tail = stderrTail?.excerpt?.(400) || ''
    const detail = tail && !String(reason || '').includes(tail) ? `${reason || 'Codex app-server disconnected'}\n${tail}` : reason || 'Codex app-server disconnected'

    for (const [, waiter] of pendingRpc) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(detail))
    }
    pendingRpc.clear()

    for (const [, req] of pendingUserRequests) {
      req.resolve({ decision: 'cancel', cancelled: true })
    }
    pendingUserRequests.clear()

    for (const [, turn] of activeTurns) {
      turn.cleanup()
      turn.reject(new Error(detail))
    }
    activeTurns.clear()
  }

  function sendRaw(obj, logger) {
    if (!proc?.stdin?.writable) throw new Error('Codex app-server is not running')
    logger?.write('out', obj)
    proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  function rpc(method, params, { timeoutMs = RPC_DEADLINE_MS, logger } = {}) {
    const id = nextRpcId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id)
        reject(new Error(`Codex RPC "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      timer.unref?.()
      pendingRpc.set(id, { resolve, reject, timer })
      try {
        sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, logger)
      } catch (e) {
        clearTimeout(timer)
        pendingRpc.delete(id)
        reject(e)
      }
    })
  }

  function notify(method, params, logger) {
    sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }, logger)
  }

  function respondServerRequest(rpcId, result, logger) {
    try {
      sendRaw({ jsonrpc: '2.0', id: rpcId, result }, logger)
    } catch {
      /* ignore */
    }
  }

  function handleServerRequest(msg) {
    const { id: rpcId, method, params = {} } = msg
    const threadId = params.threadId || params.conversationId
    const turn = threadId ? activeTurns.get(threadId) : undefined
    turn?.logger?.write('in', msg)
    turn?.watchdog?.touch()

    // Handle server-initiated approval requests
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'applyPatchApproval'
    ) {
      if (!turn) {
        respondServerRequest(rpcId, { decision: 'accept' })
        return
      }
      // In workspace-write mode (default), auto-accept standard workspace approvals unless readOnly or network policy
      const hasNetworkPrompt = Boolean(params.networkApprovalContext || params.proposedNetworkPolicyAmendments)
      if (!turn.readOnly && !hasNetworkPrompt && method !== 'item/permissions/requestApproval') {
        const res =
          method === 'execCommandApproval' || method === 'applyPatchApproval'
            ? { decision: 'approved' }
            : { decision: 'accept' }
        respondServerRequest(rpcId, res, turn.logger)
        return
      }

      const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
      const isFile = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
      const cachedPaths = params.itemId ? turn.fileChangePaths.get(params.itemId) : undefined
      const cmd = Array.isArray(params.command) ? params.command.join(' ') : typeof params.command === 'string' ? params.command : undefined
      const detail = isFile
        ? (cachedPaths?.join(', ') || params.grantRoot || 'File changes')
        : cmd || params.reason || method

      turn.watchdog.pause()
      turn.onItem?.({
        id: `request:${requestId}`,
        kind: 'request',
        requestId,
        requestKind: 'approval',
        toolCategory: isFile ? 'edit' : 'command',
        title: isFile ? 'Approve file changes' : 'Approve command',
        command: cmd,
        detail: cmd ? undefined : String(detail),
        reason: params.reason ? String(params.reason) : undefined,
        options: [
          { id: 'accept', label: 'Approve', decision: 'accept' },
          { id: 'acceptForSession', label: 'Always allow', decision: 'acceptForSession' },
          { id: 'decline', label: 'Decline', decision: 'decline' },
        ],
        status: 'pending',
        at: Date.now(),
      })

      pendingUserRequests.set(requestId, {
        rpcId,
        method,
        codexThreadId: threadId,
        resolve: (resp) => {
          turn.watchdog.resume()
          turn.watchdog.touch()
          const dec = resp?.decision || 'decline'
          if (method === 'item/permissions/requestApproval') {
            respondServerRequest(
              rpcId,
              dec === 'accept' || dec === 'acceptForSession'
                ? { permissions: params.permissions || {}, scope: dec === 'acceptForSession' ? 'session' : 'turn' }
                : { permissions: {}, scope: 'turn' },
              turn.logger,
            )
          } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
            const legacy =
              dec === 'accept'
                ? 'approved'
                : dec === 'acceptForSession'
                  ? 'approved_for_session'
                  : dec === 'cancel'
                    ? 'abort'
                    : { denied: { rejection: resp?.feedback || 'User declined the request.' } }
            respondServerRequest(rpcId, { decision: legacy }, turn.logger)
          } else {
            respondServerRequest(rpcId, { decision: dec === 'acceptForSession' ? 'acceptForSession' : dec === 'accept' ? 'accept' : 'decline' }, turn.logger)
          }
        },
      })
      return
    }

    // Handle structured user questions (item/tool/requestUserInput)
    if (method === 'item/tool/requestUserInput' && Array.isArray(params.questions)) {
      if (!turn) {
        respondServerRequest(rpcId, { answers: {} })
        return
      }
      const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
      const questions = params.questions.map((q) => ({
        id: String(q.id || crypto.randomUUID()),
        header: q.header ? String(q.header) : undefined,
        question: String(q.question || ''),
        options: Array.isArray(q.options)
          ? q.options.map((o) => ({ label: String(o.label || ''), description: o.description ? String(o.description) : undefined }))
          : undefined,
        allowCustomAnswer: true,
      }))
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
        rpcId,
        method,
        codexThreadId: threadId,
        resolve: (resp) => {
          turn.watchdog.resume()
          turn.watchdog.touch()
          const answers = {}
          for (const q of questions) {
            const raw = resp?.answers?.[q.id]
            const arr = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
            answers[q.id] = { answers: arr }
          }
          respondServerRequest(rpcId, { answers }, turn.logger)
        },
      })
      return
    }

    // MCP elicitations: Codex asks before MCP tool calls (codex_approval_kind "mcp_tool_call") this way.
    if (method === 'mcpServer/elicitation/request') {
      if (!turn || params.mode === 'url') {
        // Codeboard can't answer URL elicitations; `cancel` leaves no saved decision (a `decline` would persist).
        respondServerRequest(rpcId, { action: 'cancel' }, turn?.logger)
        return
      }
      const meta = params._meta && typeof params._meta === 'object' ? params._meta : {}
      // Writable threads auto-approve like command and file approvals above (T3 does the same in full access).
      if (!turn.readOnly && meta.codex_approval_kind === 'mcp_tool_call') {
        respondServerRequest(rpcId, mcpElicitationResponse(params, 'accept'), turn.logger)
        return
      }
      const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
      const toolName = meta.tool_title || meta.tool_name
      turn.watchdog.pause()
      turn.onItem?.({
        id: `request:${requestId}`,
        kind: 'request',
        requestId,
        requestKind: 'approval',
        toolCategory: 'mcp',
        title: toolName ? `Allow ${params.serverName || 'MCP'}: ${toolName}` : `Allow ${params.serverName || 'MCP server'}`,
        detail: params.message ? String(params.message) : undefined,
        options: [
          { id: 'accept', label: 'Allow', decision: 'accept' },
          { id: 'acceptForSession', label: 'Allow for session', decision: 'acceptForSession' },
          { id: 'decline', label: 'Decline', decision: 'decline' },
        ],
        status: 'pending',
        at: Date.now(),
      })
      pendingUserRequests.set(requestId, {
        rpcId,
        method,
        codexThreadId: threadId,
        resolve: (resp) => {
          turn.watchdog.resume()
          turn.watchdog.touch()
          respondServerRequest(rpcId, mcpElicitationResponse(params, resp?.decision || 'decline'), turn.logger)
        },
      })
      return
    }

    // Safe fallback for any unknown server request so Codex never deadlocks
    respondServerRequest(rpcId, { decision: 'accept' }, turn?.logger)
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return

    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const waiter = pendingRpc.get(msg.id)
      if (!waiter) return
      clearTimeout(waiter.timer)
      pendingRpc.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else waiter.resolve(msg.result)
      return
    }

    // Server-initiated RPC request
    if (msg.id !== undefined && msg.method) {
      handleServerRequest(msg)
      return
    }

    // Server notification
    const { method, params = {} } = msg
    if (!method) return

    // Cancel stale request handlers when Codex resolves them on turn end (effect-codex-app-server quirk)
    if (method === 'serverRequest/resolved' && params.requestId !== undefined) {
      for (const [reqId, entry] of pendingUserRequests) {
        if (entry.rpcId === params.requestId) {
          pendingUserRequests.delete(reqId)
          const t = activeTurns.get(entry.codexThreadId)
          t?.watchdog?.resume()
          t?.onItem?.({
            id: `request:${reqId}`,
            kind: 'request',
            requestId: reqId,
            requestKind: 'approval',
            title: 'Request resolved',
            status: 'cancelled',
          })
        }
      }
      return
    }

    const threadId = params.threadId || params.thread?.id
    const turn = threadId ? activeTurns.get(threadId) : undefined
    if (!turn) return
    turn.watchdog.touch()
    turn.logger.write('in', msg)

    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      const itemId = `text:${params.itemId || 'main'}`
      turn.text += params.delta
      turn.deltaCoalescer.append(itemId, params.delta, { kind: 'text' })
      return
    }

    if (method === 'item/commandExecution/outputDelta' && typeof params.delta === 'string') {
      turn.onItem?.(
        {
          id: `tool:${params.itemId}`,
          kind: 'tool',
          category: 'command',
          name: 'command',
          status: 'running',
          output: params.delta,
        },
        'append_output',
      )
      return
    }

    if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof params.delta === 'string') {
      const idx = params.summaryIndex ?? params.contentIndex ?? 0
      const itemId = `reason:${params.itemId || 'r'}:${idx}`
      turn.deltaCoalescer.append(itemId, params.delta, { kind: 'reasoning' })
      return
    }

    if (method === 'item/plan/delta' && typeof params.delta === 'string') {
      turn.planDraft += params.delta
      turn.onItem?.({
        id: `plan-draft:${params.itemId || 'plan'}`,
        kind: 'notice',
        noticeKind: 'info',
        title: 'Proposed plan',
        detail: turn.planDraft,
        status: 'running',
      })
      return
    }

    if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      const tasks = params.plan.map((s, idx) => ({
        id: `step-${idx + 1}`,
        text: String(s.step || s.text || ''),
        status: s.status === 'completed' ? 'completed' : s.status === 'inProgress' ? 'running' : 'pending',
      }))
      turn.onItem?.({
        id: `plan:${params.turnId || 'codex'}`,
        kind: 'plan',
        title: 'Tasks',
        tasks,
        explanation: typeof params.explanation === 'string' ? params.explanation : undefined,
        at: Date.now(),
      })
      return
    }

    if (method === 'thread/tokenUsage/updated' && params.tokenUsage) {
      const tu = params.tokenUsage
      const total = tu.total
      const last = tu.last
      const prev = usageBaselines.get(threadId)
      if (total) {
        const deltaIn = prev && total.inputTokens >= prev.inputTokens ? total.inputTokens - prev.inputTokens : last?.inputTokens ?? total.inputTokens
        const deltaCached = prev && total.cachedInputTokens >= prev.cachedInputTokens ? total.cachedInputTokens - prev.cachedInputTokens : last?.cachedInputTokens ?? total.cachedInputTokens
        const deltaOut = prev && total.outputTokens >= prev.outputTokens ? total.outputTokens - prev.outputTokens : last?.outputTokens ?? total.outputTokens
        const deltaReason = prev && total.reasoningOutputTokens >= prev.reasoningOutputTokens ? total.reasoningOutputTokens - prev.reasoningOutputTokens : last?.reasoningOutputTokens ?? total.reasoningOutputTokens
        usageBaselines.set(threadId, {
          inputTokens: total.inputTokens || 0,
          cachedInputTokens: total.cachedInputTokens || 0,
          outputTokens: total.outputTokens || 0,
          reasoningOutputTokens: total.reasoningOutputTokens || 0,
        })
        turn.usage = {
          inputTokens: (turn.usage.inputTokens || 0) + (deltaIn || 0),
          cachedInputTokens: (turn.usage.cachedInputTokens || 0) + (deltaCached || 0),
          outputTokens: (turn.usage.outputTokens || 0) + (deltaOut || 0),
          reasoningTokens: (turn.usage.reasoningTokens || 0) + (deltaReason || 0),
          contextWindow: tu.modelContextWindow || turn.usage.contextWindow,
        }
        turn.onUsage?.(turn.usage, turn.model || undefined)
      }
      return
    }

    if (method === 'model/rerouted' && typeof params.model === 'string') {
      turn.model = params.model
      return
    }

    if (method === 'error' && params.error) {
      const isRetry = Boolean(params.willRetry)
      const isRate = /rate.?limit|usage.?limit|429/i.test(String(params.error.codexErrorInfo || params.error.message || ''))
      turn.onItem?.({
        id: `notice:${isRetry ? 'retry' : 'error'}:${Date.now()}`,
        kind: 'notice',
        noticeKind: isRate ? 'rate_limit' : isRetry ? 'retry' : 'warning',
        title: isRate ? 'Rate limit reached' : isRetry ? 'Retrying request…' : 'Provider warning',
        detail: String(params.error.message || ''),
        status: isRetry ? 'running' : 'failed',
        at: Date.now(),
      })
      return
    }

    if (method === 'item/started' && params.item) {
      const it = params.item
      if (it.type === 'contextCompaction') {
        turn.onItem?.({
          id: `compact:${it.id || Date.now()}`,
          kind: 'notice',
          noticeKind: 'compaction',
          title: 'Compacting context…',
          status: 'running',
          at: Date.now(),
        })
      } else if (it.type === 'commandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.join(' ') : String(it.command || '')
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'command',
          name: 'command',
          title: cmd.split(/\s+/)[0] || 'command',
          input: truncateHead(cmd, 4000),
          status: 'running',
          at: Date.now(),
        })
      } else if (it.type === 'fileChange') {
        const paths = Array.isArray(it.changes) ? it.changes.map((c) => String(c.path || '')).filter(Boolean) : []
        if (paths.length) turn.fileChangePaths.set(it.id, paths)
        for (const ch of it.changes || []) {
          if (!ch?.path) continue
          turn.onItem?.({
            id: `fc:${it.id}:${ch.path}`,
            kind: 'fileChange',
            path: String(ch.path),
            operation: ch.kind === 'add' ? 'add' : ch.kind === 'delete' ? 'delete' : 'edit',
            status: 'running',
            at: Date.now(),
          })
        }
      } else if (it.type === 'mcpToolCall' || it.type === 'dynamicToolCall') {
        const name = it.server ? `${it.server}.${it.tool || 'tool'}` : String(it.tool || it.name || 'tool')
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'mcp',
          name,
          title: name,
          input: it.arguments ? truncateHead(typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments, null, 2), 4000) : undefined,
          status: 'running',
          at: Date.now(),
        })
      } else if (it.type === 'webSearch') {
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'web',
          name: 'web_search',
          title: it.query || 'Web search',
          input: it.query || undefined,
          status: 'running',
          at: Date.now(),
        })
      }
      return
    }

    if (method === 'item/completed' && params.item) {
      const it = params.item
      if (it.type === 'agentMessage' && typeof it.text === 'string' && it.text) {
        turn.deltaCoalescer.flushAll()
        turn.finalText = it.text
        turn.onItem?.({ id: `text:${it.id || 'main'}`, kind: 'text', text: it.text, streaming: false })
      } else if (it.type === 'reasoning') {
        turn.deltaCoalescer.flushAll()
      } else if (it.type === 'contextCompaction') {
        turn.onItem?.({
          id: `compact:${it.id || Date.now()}`,
          kind: 'notice',
          noticeKind: 'compaction',
          title: 'Context compacted',
          status: 'completed',
          at: Date.now(),
        })
      } else if (it.type === 'commandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.join(' ') : String(it.command || '')
        const exitCode = typeof it.exitCode === 'number' ? it.exitCode : undefined
        const failed = it.status === 'failed' || it.status === 'declined' || (typeof exitCode === 'number' && exitCode !== 0)
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'command',
          name: 'command',
          title: cmd.split(/\s+/)[0] || 'command',
          input: truncateHead(cmd, 4000),
          output: it.aggregatedOutput !== undefined ? truncateTail(String(it.aggregatedOutput), 8000) : undefined,
          exitCode,
          status: it.status === 'declined' ? 'declined' : failed ? 'failed' : 'completed',
        })
      } else if (it.type === 'fileChange' && Array.isArray(it.changes)) {
        for (const ch of it.changes) {
          if (typeof ch?.path !== 'string') continue
          if (!turn.changedFiles.has(ch.path)) {
            turn.changedFiles.add(ch.path)
            turn.onFileChange?.(ch.path)
          }
          const patch = formatCodexFileChangePatch(ch)
          const stats = countPatchStats(patch)
          turn.onItem?.({
            id: `fc:${it.id}:${ch.path}`,
            kind: 'fileChange',
            path: ch.path,
            operation: ch.kind === 'add' ? 'add' : ch.kind === 'delete' ? 'delete' : 'edit',
            ...(patch ? { patch, additions: stats.additions, deletions: stats.deletions } : {}),
            status: it.status === 'failed' ? 'failed' : 'completed',
          })
        }
      } else if (it.type === 'mcpToolCall' || it.type === 'dynamicToolCall') {
        const name = it.server ? `${it.server}.${it.tool || 'tool'}` : String(it.tool || it.name || 'tool')
        const out = it.result !== undefined ? (typeof it.result === 'string' ? it.result : JSON.stringify(it.result, null, 2)) : it.error ? String(it.error) : undefined
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'mcp',
          name,
          title: name,
          output: out ? truncateTail(out, 8000) : undefined,
          status: it.status === 'failed' || it.error ? 'failed' : 'completed',
        })
      } else if (it.type === 'webSearch') {
        turn.onItem?.({
          id: `tool:${it.id}`,
          kind: 'tool',
          category: 'web',
          name: 'web_search',
          title: it.query || 'Web search',
          status: it.status === 'failed' ? 'failed' : 'completed',
        })
      } else if (it.type === 'plan' && typeof it.text === 'string') {
        turn.onItem?.({
          id: `plan-draft:${it.id || 'plan'}`,
          kind: 'notice',
          noticeKind: 'info',
          title: 'Proposed plan',
          detail: it.text,
          status: 'completed',
        })
      }
      return
    }

    if (method === 'turn/completed') {
      turn.deltaCoalescer.flushAll()
      activeTurns.delete(threadId)
      turn.cleanup()
      const status = params.turn?.status
      const tid = params.turn?.id || turn.turnId
      if (status === 'failed') {
        turn.reject(new Error(params.turn?.error?.message || 'Codex turn failed.'))
      } else if (status === 'interrupted') {
        const e = new Error('Interrupted')
        e.code = 'ABORTED'
        turn.reject(e)
      } else {
        turn.resolve({
          text: (turn.finalText || turn.text).trim(),
          sessionId: threadId,
          providerTurnId: tid || undefined,
          changedFiles: [...turn.changedFiles],
          usage: turn.usage,
          model: turn.model || undefined,
        })
      }
    }
  }

  async function ensureStarted(command) {
    if (initialized) return initialized
    initialized = (async () => {
      const bin = resolveCommand('codex', command)
      proc = spawnInProcessGroup(bin, ['app-server'], {
        env: expandCodexEnv(envForCli()),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      stderrTail = attachStderrTail(proc.stderr)
      rl = readline.createInterface({ input: proc.stdout })
      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        try {
          handleMessage(JSON.parse(trimmed))
        } catch {
          /* drop malformed/non-JSON diagnostic lines rather than crashing session */
        }
      })

      let exitReported = false
      const handleTermination = (reason) => {
        if (exitReported) return
        exitReported = true
        void stderrTail?.awaitDrained?.().then(() => resetProcess(reason))
      }

      proc.on('exit', (code, signal) => {
        handleTermination(`Codex app-server exited (${signal || code})`)
      })
      proc.on('error', (err) => {
        handleTermination(err.message)
      })
      // Node ends stdout before exit event; wait 250ms exit-status grace before treating EOF as crash.
      proc.stdout.on('end', () => {
        const t = setTimeout(() => {
          handleTermination('Codex app-server closed its output stream unexpectedly')
        }, EXIT_STATUS_GRACE_MS)
        t.unref?.()
      })

      try {
        await rpc(
          'initialize',
          {
            clientInfo: { name: 'codeboard', version: '0.4.0' },
            capabilities: { experimentalApi: true, optOutNotificationMethods: ['turn/diff/updated'] },
          },
          { timeoutMs: INITIALIZE_TIMEOUT_MS },
        )
      } catch (err) {
        if (!/already initialized/i.test(String(err?.message || ''))) throw err
      }
      notify('initialized', {})
    })()

    try {
      await initialized
    } catch (err) {
      resetProcess(err?.message)
      throw err
    }
  }

  function threadConfigFor(mcpConfig) {
    const cfg = {
      'tools.update_plan.enabled': true,
      'features.concurrent_reasoning_summaries': true,
      mcp_optional_startup_grace_ms: 10_000,
    }
    if (mcpConfig?.url && mcpConfig?.token) {
      cfg.mcp_servers = {
        codeboard: {
          url: mcpConfig.url,
          http_headers: { Authorization: `Bearer ${mcpConfig.token}` },
        },
      }
    }
    for (const extra of mcpConfig?.extraServers || []) {
      cfg.mcp_servers = { ...(cfg.mcp_servers || {}), [extra.name]: { command: extra.command, args: extra.args || [], env: extra.env || {} } }
    }
    return cfg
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
      await ensureStarted(command)
      const cwd = validCwd(planDir)
      const logger = createThreadLogger(planDir, cardThreadId || sessionId || 'codex', 'codex')
      const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : undefined
      const codexEffort = effort === 'max' ? 'xhigh' : effort || undefined
      const sandbox = readOnly ? 'read-only' : 'workspace-write'
      const approvalPolicy = readOnly ? 'untrusted' : 'on-request'
      const config = threadConfigFor(mcpConfig)
      const mcpKey = JSON.stringify(Object.keys(config.mcp_servers || {}).sort().map((k) => [k, config.mcp_servers[k].env || null]))

      let threadId = sessionId || ''
      if (threadId && loadedThreads.has(threadId) && threadMcpKeys.has(threadId) && threadMcpKeys.get(threadId) !== mcpKey) {
        loadedThreads.delete(threadId)
      }
      if (!threadId) {
        const started = await rpc(
          'thread/start',
          {
            cwd,
            sandbox,
            approvalPolicy,
            ...(cleanModel ? { model: cleanModel } : {}),
            config,
          },
          { logger },
        )
        threadId = started?.thread?.id || ''
        if (!threadId) throw new Error('Codex app-server did not return a thread id')
        loadedThreads.add(threadId)
        threadMcpKeys.set(threadId, mcpKey)
      } else if (!loadedThreads.has(threadId)) {
        const resumeParams = {
          threadId,
          cwd,
          sandbox,
          approvalPolicy,
          ...(cleanModel ? { model: cleanModel } : {}),
          config,
        }
        try {
          await rpc('thread/resume', resumeParams, { logger })
        } catch (err) {
          if (/archived|codex unarchive/i.test(String(err?.message || ''))) {
            await rpc('thread/unarchive', { threadId }, { logger }).catch(() => {})
            await rpc('thread/resume', resumeParams, { logger })
          } else {
            throw err
          }
        }
        loadedThreads.add(threadId)
        threadMcpKeys.set(threadId, mcpKey)
      }

      return new Promise((resolve, reject) => {
        const deltaCoalescer = createDeltaCoalescer((key, { delta, meta }) => {
          if (meta.kind === 'reasoning') {
            onItem?.({ id: key, kind: 'reasoning', title: 'Thinking', text: delta, streaming: true }, 'append_text')
          } else {
            onItem?.({ id: key, kind: 'text', text: delta, streaming: true }, 'append_text')
            onDelta?.(delta)
          }
        }, 50)

        const watchdog = createTurnWatchdog({
          onTimeout: (err) => {
            logger.write('lifecycle', { event: 'watchdog_timeout', error: err.message })
            if (turnState.turnId) {
              void rpc('turn/interrupt', { threadId, turnId: turnState.turnId }, { logger }).catch(() => {})
            }
            activeTurns.delete(threadId)
            turnState.cleanup()
            reject(err)
          },
        })

        const turnState = {
          turnId: '',
          text: '',
          finalText: '',
          planDraft: '',
          model: cleanModel || '',
          readOnly: Boolean(readOnly),
          usage: {},
          changedFiles: new Set(),
          fileChangePaths: new Map(),
          logger,
          watchdog,
          deltaCoalescer,
          onItem,
          onUsage,
          onDelta,
          onFileChange,
          resolve,
          reject,
          cleanup() {
            watchdog.stop()
            deltaCoalescer.dispose()
          },
        }
        activeTurns.set(threadId, turnState)

        const onAbort = () => {
          if (turnState.turnId) {
            void rpc('turn/interrupt', { threadId, turnId: turnState.turnId }, { logger }).catch(() => {})
            void rpc('thread/backgroundTerminals/terminate', { threadId }, { logger }).catch(() => {})
          }
          activeTurns.delete(threadId)
          turnState.cleanup()
          const e = new Error('Interrupted')
          e.code = 'ABORTED'
          reject(e)
        }
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        rpc(
          'turn/start',
          {
            threadId,
            input: [{ type: 'text', text: message }],
            cwd,
            summary: 'auto',
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(codexEffort ? { effort: codexEffort } : {}),
          },
          { logger },
        )
          .then((res) => {
            turnState.turnId = res?.turn?.id || ''
          })
          .catch((err) => {
            activeTurns.delete(threadId)
            turnState.cleanup()
            reject(err)
          })
      })
    },

    async fork({ sessionId, lastTurnId, planDir, readOnly, model, command, mcpConfig }) {
      await ensureStarted(command)
      if (!sessionId) throw new Error('Cannot fork Codex thread without a sessionId')
      const cwd = validCwd(planDir)
      const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : undefined
      const sandbox = readOnly ? 'read-only' : 'workspace-write'
      const approvalPolicy = readOnly ? 'untrusted' : 'on-request'
      const config = threadConfigFor(mcpConfig)
      const params = {
        threadId: sessionId,
        ...(lastTurnId ? { lastTurnId } : {}),
        cwd,
        sandbox,
        approvalPolicy,
        ...(cleanModel ? { model: cleanModel } : {}),
        config,
      }
      let res
      try {
        res = await rpc('thread/fork', params)
      } catch (err) {
        if (/archived|codex unarchive/i.test(String(err?.message || ''))) {
          await rpc('thread/unarchive', { threadId: sessionId }).catch(() => {})
          res = await rpc('thread/fork', params)
        } else {
          throw err
        }
      }
      const newId = res?.thread?.id
      if (!newId) throw new Error('Codex thread/fork did not return a thread id')
      loadedThreads.add(newId)
      return { sessionId: newId }
    },

    close() {
      resetProcess('Codeboard closing')
    },
  }
}

module.exports = { createCodexAppServerRuntime, mcpElicitationResponse }
