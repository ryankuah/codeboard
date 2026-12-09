// Claude Code adapter using @anthropic-ai/claude-agent-sdk (pinned 0.3.337).
// Implements streaming input + partial messages, thinking/text deltas, tool_use/tool_result pairing,
// TodoWrite & Task* -> plan, compact_boundary, canUseTool approvals/questions, is_error result quirks,
// process-group isolation, stderr drain, quiet watchdog, NDJSON logging, and native forkSession.
const crypto = require('node:crypto')
const {
  attachStderrTail,
  countPatchStats,
  createDeltaCoalescer,
  createThreadLogger,
  createTurnWatchdog,
  killProcessGroup,
  spawnInProcessGroup,
  truncateHead,
  truncateTail,
  validCwd,
} = require('./runtime-utils.cjs')

let claudeSdkPromise = null
function loadClaudeSdk() {
  if (!claudeSdkPromise) {
    claudeSdkPromise = import('@anthropic-ai/claude-agent-sdk')
  }
  return claudeSdkPromise
}

function withoutShadowedWarning(fn) {
  const orig = process.emitWarning
  process.emitWarning = function patchedEmitWarning(warning, ...rest) {
    const code = typeof rest[0] === 'object' && rest[0] ? rest[0].code : rest[1]
    if (code === 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') return
    return orig.call(this, warning, ...rest)
  }
  try {
    return fn()
  } finally {
    process.emitWarning = orig
  }
}

function classifyClaudeTool(rawName) {
  const norm = String(rawName || '').toLowerCase().replace(/[\s_-]+/g, '')
  if (norm === 'bash') return 'command'
  if (norm === 'edit' || norm === 'multiedit' || norm === 'notebookedit' || norm === 'write') return 'edit'
  if (norm === 'read') return 'read'
  if (norm === 'glob' || norm === 'grep' || norm === 'ls' || norm === 'toolsearch') return 'search'
  if (norm === 'webfetch' || norm === 'websearch') return 'web'
  if (norm === 'agent' || norm === 'task') return 'subagent'
  if (String(rawName || '').startsWith('mcp__')) return 'mcp'
  return 'mcp'
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return ''
  if (typeof input.command === 'string') return truncateHead(input.command, 4000)
  if (typeof input.file_path === 'string') return input.file_path
  if (typeof input.path === 'string') return input.path
  if (typeof input.pattern === 'string') return input.pattern
  if (typeof input.query === 'string') return input.query
  if (typeof input.url === 'string') return input.url
  if (typeof input.description === 'string') return input.description
  try {
    return truncateHead(JSON.stringify(input, null, 2), 4000)
  } catch {
    return ''
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => {
      if (typeof b === 'string') return b
      if (b && b.type === 'text' && typeof b.text === 'string') return b.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function formatStructuredPatch(structuredPatch, filePath) {
  if (!Array.isArray(structuredPatch) || !structuredPatch.length) return ''
  const lines = [`--- a/${filePath || 'file'}`, `+++ b/${filePath || 'file'}`]
  for (const hunk of structuredPatch) {
    if (!hunk || !Array.isArray(hunk.lines)) continue
    lines.push(`@@ -${hunk.oldStart ?? 1},${hunk.oldLines ?? 0} +${hunk.newStart ?? 1},${hunk.newLines ?? 0} @@`)
    for (const l of hunk.lines) lines.push(String(l))
  }
  return lines.join('\n')
}

const FAILURE_TERMINAL_REASONS = new Set([
  'api_error',
  'malformed_tool_use_exhausted',
  'budget_exhausted',
  'structured_output_retry_exhausted',
  'tool_deferred_unavailable',
  'turn_setup_failed',
  'blocking_limit',
  'rapid_refill_breaker',
  'prompt_too_long',
  'image_error',
  'model_error',
])

function createClaudeRuntime({ resolveCommand, envForCli }) {
  const pendingRequests = new Map() // requestId -> { resolve, kind, toolName, toolInput, toolUseID }

  function respondRequest(requestId, response = {}) {
    const waiter = pendingRequests.get(requestId)
    if (!waiter) return false
    pendingRequests.delete(requestId)
    waiter.resolve(response)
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
      const sdk = await loadClaudeSdk()
      const bin = resolveCommand('claude', command)
      const cwd = validCwd(planDir)
      const logger = createThreadLogger(planDir, cardThreadId || sessionId || 'claude', 'claude')
      const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : undefined
      const cleanEffort =
        typeof effort === 'string' && /^(low|medium|high|max)$/i.test(effort.trim())
          ? effort.trim().toLowerCase()
          : effort === 'xhigh'
            ? 'max'
            : undefined

      const abortController = new AbortController()
      let childPid = null
      let stderrTail = null

      const killChild = () => {
        if (childPid) killProcessGroup(childPid, 1500)
        try {
          abortController.abort()
        } catch {
          /* ignore */
        }
      }

      if (signal) {
        if (signal.aborted) killChild()
        else signal.addEventListener('abort', killChild, { once: true })
      }

      const watchdog = createTurnWatchdog({
        onTimeout: (err) => {
          logger.write('lifecycle', { event: 'watchdog_timeout', error: err.message })
          killChild()
        },
      })

      // Streaming single-turn input async iterable (matches T3 Code's streaming input pattern)
      const promptUuid = crypto.randomUUID()
      const inputQueue = [
        {
          type: 'user',
          uuid: promptUuid,
          session_id: sessionId || '',
          parent_tool_use_id: null,
          message: { role: 'user', content: message },
        },
      ]
      let finishInput = null
      let inputEnded = false
      const closeInput = () => {
        if (inputEnded) return
        inputEnded = true
        finishInput?.()
      }
      const promptIterable = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (inputQueue.length) {
                return { value: inputQueue.shift(), done: false }
              }
              if (inputEnded) return { value: undefined, done: true }
              await new Promise((resolve) => {
                finishInput = resolve
              })
              return { value: undefined, done: true }
            },
            async return() {
              inputEnded = true
              return { value: undefined, done: true }
            },
          }
        },
      }

      // Per-turn tracking state
      let nextSessionId = sessionId || ''
      let providerMessageId = ''
      let activeModel = cleanModel || ''
      let streamedText = ''
      let lastAssistantText = ''
      let resultText = ''
      const changedFiles = new Set()
      const toolRecords = new Map() // tool_use_id -> { name, category, input, filePath }
      const taskMap = new Map() // taskId -> { id, text, status }
      const streamBlocks = new Map() // blockIndex -> { kind: 'text' | 'reasoning', itemId }
      let currentMessageId = ''
      let compactionItemId = ''
      let turnUsage = {}

      const emitItem = (item, mode = 'upsert') => {
        onItem?.(item, mode)
      }

      const deltaCoalescer = createDeltaCoalescer((key, { delta, meta }) => {
        if (meta.kind === 'reasoning') {
          emitItem({ id: key, kind: 'reasoning', title: 'Thinking', text: delta, streaming: true }, 'append_text')
        } else {
          emitItem({ id: key, kind: 'text', text: delta, streaming: true }, 'append_text')
          onDelta?.(delta)
        }
      }, 50)

      const emitTaskPlan = (planId = 'claude-tasks') => {
        const tasks = [...taskMap.values()]
        if (!tasks.length) return
        emitItem({ id: planId, kind: 'plan', title: 'Tasks', tasks, at: Date.now() })
      }

      // canUseTool callback handles AskUserQuestion, ExitPlanMode, and interactive approvals
      const canUseTool = async (toolName, toolInput, callbackOptions = {}) => {
        watchdog.pause()
        const toolUseID = callbackOptions.toolUseID || crypto.randomUUID()
        try {
          if (toolName === 'ExitPlanMode') {
            const planText = typeof toolInput?.plan === 'string' ? toolInput.plan : ''
            if (planText.trim()) {
              emitItem({
                id: `plan:${toolUseID}`,
                kind: 'notice',
                noticeKind: 'info',
                title: 'Proposed plan',
                detail: planText.trim(),
                at: Date.now(),
              })
            }
            return {
              behavior: 'deny',
              message: 'The client captured your proposed plan. Stop here and wait for the user feedback or implementation request.',
              toolUseID,
            }
          }

          if (toolName === 'AskUserQuestion' && Array.isArray(toolInput?.questions)) {
            const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
            const questions = toolInput.questions.map((q) => ({
              id: String(q.question || crypto.randomUUID()),
              header: q.header ? String(q.header) : undefined,
              question: String(q.question || ''),
              options: Array.isArray(q.options)
                ? q.options.map((o) => ({ label: String(o.label || ''), description: o.description ? String(o.description) : undefined }))
                : undefined,
              multiSelect: Boolean(q.multiSelect),
              allowCustomAnswer: true,
            }))
            emitItem({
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
            const answer = await new Promise((resolve) => {
              pendingRequests.set(requestId, { resolve, kind: 'question' })
              callbackOptions.signal?.addEventListener(
                'abort',
                () => {
                  pendingRequests.delete(requestId)
                  resolve({ cancelled: true })
                },
                { once: true },
              )
            })
            if (answer.cancelled) {
              emitItem({
                id: `request:${requestId}`,
                kind: 'request',
                requestId,
                requestKind: 'question',
                title: questions[0]?.header || 'Question',
                questions,
                status: 'cancelled',
              })
              return { behavior: 'deny', message: 'User cancelled the question.', toolUseID }
            }
            const formatted = {}
            for (const q of questions) {
              const val = answer.answers?.[q.id]
              formatted[q.question] = Array.isArray(val) ? val.join(', ') : String(val ?? '')
            }
            return {
              behavior: 'allow',
              updatedInput: { questions: toolInput.questions, answers: formatted },
              toolUseID,
            }
          }

          // Auto-allow in workspace-write mode unless readOnly or dangerous/ask rule triggers
          if (!readOnly && !callbackOptions.matchedAskRule) {
            return { behavior: 'allow', updatedInput: toolInput, toolUseID }
          }

          const requestId = `req-${crypto.randomUUID().slice(0, 8)}`
          const category = classifyClaudeTool(toolName)
          const cmd = typeof toolInput?.command === 'string' ? toolInput.command : undefined
          emitItem({
            id: `request:${requestId}`,
            kind: 'request',
            requestId,
            requestKind: 'approval',
            toolCategory: category,
            title: callbackOptions.title || `Allow ${toolName}?`,
            command: cmd,
            detail: cmd ? undefined : summarizeToolInput(toolName, toolInput),
            reason: callbackOptions.decisionReason || undefined,
            options: [
              { id: 'accept', label: 'Approve', decision: 'accept' },
              { id: 'acceptForSession', label: 'Always allow', decision: 'acceptForSession' },
              { id: 'decline', label: 'Decline', decision: 'decline' },
            ],
            status: 'pending',
            at: Date.now(),
          })
          const resp = await new Promise((resolve) => {
            pendingRequests.set(requestId, { resolve, kind: 'approval' })
            callbackOptions.signal?.addEventListener(
              'abort',
              () => {
                pendingRequests.delete(requestId)
                resolve({ decision: 'cancel' })
              },
              { once: true },
            )
          })
          if (resp.decision === 'accept' || resp.decision === 'acceptForSession') {
            return {
              behavior: 'allow',
              updatedInput: toolInput,
              toolUseID,
              ...(resp.decision === 'acceptForSession' && Array.isArray(callbackOptions.suggestions)
                ? { updatedPermissions: callbackOptions.suggestions }
                : {}),
            }
          }
          return {
            behavior: 'deny',
            message: resp.feedback || 'User declined tool execution.',
            toolUseID,
            ...(resp.decision === 'cancel' ? { interrupt: true } : {}),
          }
        } finally {
          watchdog.resume()
          watchdog.touch()
        }
      }

      const mcpServerMap = {}
      if (mcpConfig?.mcpServerEntry) mcpServerMap.codeboard = mcpConfig.mcpServerEntry
      // Extra stdio servers, e.g. agent-device pinned to the simulator the thread references.
      for (const extra of mcpConfig?.extraServers || []) {
        mcpServerMap[extra.name] = { type: 'stdio', command: extra.command, args: extra.args || [], env: extra.env || {} }
      }
      const mcpServers = Object.keys(mcpServerMap).length ? mcpServerMap : undefined
      const options = {
        cwd,
        env: envForCli(),
        pathToClaudeCodeExecutable: bin,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        permissionMode: readOnly ? 'dontAsk' : 'bypassPermissions',
        ...(readOnly ? { disallowedTools: ['Edit', 'Write', 'Bash', 'NotebookEdit'] } : { allowDangerouslySkipPermissions: true }),
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
        ...(sessionId ? { resume: sessionId } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        includePartialMessages: true,
        thinking: { type: 'adaptive', display: 'summarized' },
        canUseTool,
        abortController,
        spawnClaudeCodeProcess: (spawnOpts) => {
          const proc = spawnInProcessGroup(spawnOpts.command, spawnOpts.args, {
            cwd: spawnOpts.cwd || cwd,
            env: spawnOpts.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          childPid = proc.pid || null
          stderrTail = attachStderrTail(proc.stderr, {
            onChunk: (chunk) => logger.write('stderr', chunk),
          })
          return proc
        },
      }

      logger.write('out', { op: 'query', model: cleanModel, effort: cleanEffort, readOnly, resume: Boolean(sessionId), message })
      const q = withoutShadowedWarning(() => sdk.query({ prompt: promptIterable, options }))

      // Iterate Query directly (avoids raw generator return() deadlock noted in ClaudeAdapterV2).
      const directIterable = { [Symbol.asyncIterator]: () => q }

      try {
        for await (const ev of directIterable) {
          if (!ev || typeof ev !== 'object') continue
          watchdog.touch()
          logger.write('in', ev)
          if (typeof ev.session_id === 'string' && ev.session_id) nextSessionId = ev.session_id

          // ── Streaming partial events ──
          if (ev.type === 'stream_event' && !ev.parent_tool_use_id) {
            const inner = ev.event
            if (inner?.type === 'message_start') {
              currentMessageId = inner.message?.id || `msg-${Date.now()}`
              if (inner.message?.model && inner.message.model !== '<synthetic>') activeModel = inner.message.model
              streamBlocks.clear()
              const u = inner.message?.usage
              if (u) {
                turnUsage = {
                  inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
                  cachedInputTokens: u.cache_read_input_tokens || 0,
                  cacheCreationTokens: u.cache_creation_input_tokens || 0,
                  outputTokens: u.output_tokens || 0,
                }
                onUsage?.(turnUsage, activeModel || undefined)
              }
            } else if (inner?.type === 'message_delta' && inner.usage) {
              const u = inner.usage
              if (typeof u.output_tokens === 'number') turnUsage = { ...turnUsage, outputTokens: u.output_tokens }
              onUsage?.(turnUsage, activeModel || undefined)
            } else if (inner?.type === 'content_block_start') {
              const b = inner.content_block
              const idx = inner.index
              if (b?.type === 'thinking') {
                const itemId = `${currentMessageId}:thinking:${idx}`
                streamBlocks.set(idx, { kind: 'reasoning', itemId })
                if (b.thinking) deltaCoalescer.append(itemId, b.thinking, { kind: 'reasoning' })
              } else if (b?.type === 'text') {
                const itemId = `${currentMessageId}:text:${idx}`
                streamBlocks.set(idx, { kind: 'text', itemId })
                if (b.text) {
                  streamedText += b.text
                  deltaCoalescer.append(itemId, b.text, { kind: 'text' })
                }
              }
            } else if (inner?.type === 'content_block_delta') {
              const slot = streamBlocks.get(inner.index)
              if (inner.delta?.type === 'thinking_delta' && typeof inner.delta.thinking === 'string') {
                const itemId = slot?.itemId || `${currentMessageId}:thinking:${inner.index}`
                deltaCoalescer.append(itemId, inner.delta.thinking, { kind: 'reasoning' })
              } else if (inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
                const itemId = slot?.itemId || `${currentMessageId}:text:${inner.index}`
                streamedText += inner.delta.text
                deltaCoalescer.append(itemId, inner.delta.text, { kind: 'text' })
              }
            } else if (inner?.type === 'content_block_stop') {
              const slot = streamBlocks.get(inner.index)
              if (slot) {
                deltaCoalescer.flushKey(slot.itemId)
                streamBlocks.delete(inner.index)
              }
            }
            continue
          }

          // ── Assistant snapshot messages (tool_use, final text, TodoWrite, server tool results) ──
          if (ev.type === 'assistant') {
            if (!ev.parent_tool_use_id && typeof ev.uuid === 'string' && ev.uuid) providerMessageId = ev.uuid
            const msgModel = ev.message?.model
            if (msgModel && msgModel !== '<synthetic>') activeModel = msgModel
            const content = ev.message?.content ?? ev.content
            if (Array.isArray(content)) {
              for (const b of content) {
                if (!b || typeof b !== 'object') continue
                if (b.type === 'text' && typeof b.text === 'string' && b.text && msgModel !== '<synthetic>') {
                  lastAssistantText = b.text
                }
                if (b.type === 'tool_use' && b.id && b.name) {
                  const toolName = String(b.name)
                  const input = b.input && typeof b.input === 'object' ? b.input : {}
                  // TodoWrite -> plan item
                  if (toolName === 'TodoWrite' && Array.isArray(input.todos) && !ev.parent_tool_use_id) {
                    const tasks = input.todos.map((td, idx) => ({
                      id: `todo-${idx}`,
                      text: String(td.content || td.text || ''),
                      status: td.status === 'completed' ? 'completed' : td.status === 'in_progress' ? 'running' : 'pending',
                    }))
                    emitItem({ id: 'claude-todo-list', kind: 'plan', title: 'Tasks', tasks, at: Date.now() })
                    continue
                  }
                  const category = classifyClaudeTool(toolName)
                  const filePath =
                    typeof input.file_path === 'string'
                      ? input.file_path
                      : typeof input.notebook_path === 'string'
                        ? input.notebook_path
                        : typeof input.path === 'string'
                          ? input.path
                          : undefined
                  toolRecords.set(b.id, { name: toolName, category, input, filePath })
                  if (category === 'edit' && filePath) {
                    if (!changedFiles.has(filePath)) {
                      changedFiles.add(filePath)
                      onFileChange?.(filePath)
                    }
                    emitItem({
                      id: `fc:${b.id}`,
                      kind: 'fileChange',
                      path: filePath,
                      operation: toolName.toLowerCase() === 'write' ? 'add' : 'edit',
                      status: 'running',
                      at: Date.now(),
                    })
                  } else {
                    emitItem({
                      id: `tool:${b.id}`,
                      kind: 'tool',
                      category,
                      name: toolName,
                      title: typeof input.description === 'string' ? input.description : toolName,
                      status: 'running',
                      input: summarizeToolInput(toolName, input),
                      ...(filePath ? { filePath } : {}),
                      at: Date.now(),
                    })
                  }
                }
              }
            }
            continue
          }

          // ── User messages carrying tool_result blocks ──
          if (ev.type === 'user') {
            const content = ev.message?.content ?? ev.content
            const structuredResult = ev.tool_use_result
            if (Array.isArray(content)) {
              for (const b of content) {
                if (!b || b.type !== 'tool_result' || !b.tool_use_id) continue
                const rec = toolRecords.get(b.tool_use_id)
                const isErr = Boolean(b.is_error)
                const rawText = extractTextFromContent(b.content)

                // TaskCreate / TaskUpdate / TaskList -> plan item
                if (rec && !isErr && (rec.name === 'TaskCreate' || rec.name === 'TaskUpdate' || rec.name === 'TaskList')) {
                  if (rec.name === 'TaskList' && Array.isArray(structuredResult?.tasks)) {
                    taskMap.clear()
                    for (const tk of structuredResult.tasks) {
                      taskMap.set(String(tk.id), {
                        id: `task-${tk.id}`,
                        text: String(tk.subject || tk.title || ''),
                        status: tk.status === 'completed' ? 'completed' : tk.status === 'in_progress' ? 'running' : 'pending',
                      })
                    }
                    emitTaskPlan()
                  } else if (rec.name === 'TaskCreate') {
                    const tid = structuredResult?.task?.id || /^Task #(\S+)/.exec(rawText)?.[1] || String(taskMap.size + 1)
                    const subj = structuredResult?.task?.subject || rec.input?.subject || rawText
                    taskMap.set(String(tid), { id: `task-${tid}`, text: String(subj), status: 'pending' })
                    emitTaskPlan()
                  } else if (rec.name === 'TaskUpdate') {
                    const tid = String(rec.input?.taskId || rec.input?.id || '')
                    if (tid) {
                      if (rec.input?.status === 'deleted') {
                        taskMap.delete(tid)
                      } else {
                        const prev = taskMap.get(tid) || { id: `task-${tid}`, text: String(rec.input?.subject || tid), status: 'pending' }
                        const st =
                          rec.input?.status === 'completed'
                            ? 'completed'
                            : rec.input?.status === 'in_progress'
                              ? 'running'
                              : rec.input?.status === 'pending'
                                ? 'pending'
                                : prev.status
                        taskMap.set(tid, { ...prev, text: rec.input?.subject ? String(rec.input.subject) : prev.text, status: st })
                      }
                      emitTaskPlan()
                    }
                  }
                }

                if (!rec) continue
                if (rec.category === 'edit') {
                  const patch = structuredResult?.structuredPatch
                    ? formatStructuredPatch(structuredResult.structuredPatch, rec.filePath)
                    : undefined
                  const stats = patch ? countPatchStats(patch) : undefined
                  emitItem({
                    id: `fc:${b.tool_use_id}`,
                    kind: 'fileChange',
                    path: rec.filePath || structuredResult?.filePath || 'file',
                    operation: structuredResult?.type === 'create' ? 'add' : 'edit',
                    ...(patch ? { patch } : {}),
                    ...(stats ? { additions: stats.additions, deletions: stats.deletions } : {}),
                    status: isErr ? 'failed' : 'completed',
                  })
                } else {
                  let out = rawText
                  if (rec.category === 'command' && structuredResult && typeof structuredResult === 'object') {
                    const parts = []
                    if (structuredResult.stdout) parts.push(String(structuredResult.stdout))
                    if (structuredResult.stderr) parts.push(String(structuredResult.stderr))
                    if (parts.length) out = parts.join('\n')
                  }
                  const exitCode =
                    typeof structuredResult?.exitCode === 'number'
                      ? structuredResult.exitCode
                      : typeof structuredResult?.exit_code === 'number'
                        ? structuredResult.exit_code
                        : undefined
                  emitItem({
                    id: `tool:${b.tool_use_id}`,
                    kind: 'tool',
                    category: rec.category,
                    name: rec.name,
                    status: isErr || (typeof exitCode === 'number' && exitCode !== 0) ? 'failed' : 'completed',
                    output: truncateTail(out, 8000),
                    ...(exitCode !== undefined ? { exitCode } : {}),
                  })
                }
              }
            }
            continue
          }

          // ── System notices: compact_boundary, compacting status, api_retry, rate_limit ──
          if (ev.type === 'system') {
            if (ev.subtype === 'status' && ev.status === 'compacting') {
              compactionItemId = `compact:${ev.uuid || Date.now()}`
              emitItem({
                id: compactionItemId,
                kind: 'notice',
                noticeKind: 'compaction',
                title: 'Compacting context…',
                status: 'running',
                at: Date.now(),
              })
            } else if (ev.subtype === 'compact_boundary') {
              const id = compactionItemId || `compact:${ev.uuid || Date.now()}`
              compactionItemId = ''
              const meta = ev.compact_metadata || {}
              emitItem({
                id,
                kind: 'notice',
                noticeKind: 'compaction',
                title: 'Context compacted',
                status: 'completed',
                beforeTokens: typeof meta.pre_tokens === 'number' ? meta.pre_tokens : undefined,
                afterTokens: typeof meta.post_tokens === 'number' ? meta.post_tokens : undefined,
                at: Date.now(),
              })
            } else if (ev.subtype === 'api_retry') {
              emitItem({
                id: `retry:${ev.attempt || 1}`,
                kind: 'notice',
                noticeKind: 'retry',
                title: `Retrying request (${ev.attempt ?? 1}/${ev.max_retries ?? '?'})`,
                detail: ev.error ? String(ev.error) : undefined,
                status: 'running',
                at: Date.now(),
              })
            }
            continue
          }

          if (ev.type === 'rate_limit_event') {
            const info = ev.rate_limit_info || ev
            if (info?.status === 'rejected' && !info?.isUsingOverage) {
              emitItem({
                id: `rate-limit:${Date.now()}`,
                kind: 'notice',
                noticeKind: 'rate_limit',
                title: 'Rate limit reached',
                detail: info.resetsAt ? `Resets at ${new Date(info.resetsAt).toLocaleTimeString()}` : undefined,
                status: 'failed',
                at: Date.now(),
              })
            }
            continue
          }

          // ── Terminal result frame (handling "success" + is_error / terminal_reason quirks!) ──
          if (ev.type === 'result') {
            deltaCoalescer.flushAll()
            closeInput()
            const u = ev.usage
            if (u) {
              turnUsage = {
                inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
                cachedInputTokens: u.cache_read_input_tokens || 0,
                cacheCreationTokens: u.cache_creation_input_tokens || 0,
                outputTokens: u.output_tokens || 0,
                reasoningTokens: u.output_tokens_details?.thinking_tokens,
              }
              onUsage?.(turnUsage, activeModel || undefined)
            }
            const terminalReason = String(ev.terminal_reason || '')
            if (terminalReason === 'aborted_tools' || terminalReason === 'aborted_streaming') {
              const e = new Error('Interrupted')
              e.code = 'ABORTED'
              throw e
            }
            const isHiddenFailure =
              Boolean(ev.is_error) ||
              ev.subtype !== 'success' ||
              ev.api_error_status === 429 ||
              ev.api_error_status === 529 ||
              FAILURE_TERMINAL_REASONS.has(terminalReason)
            if (isHiddenFailure) {
              const errs = Array.isArray(ev.errors)
                ? ev.errors.filter((s) => typeof s === 'string' && !s.startsWith('[ede_diagnostic]'))
                : []
              const detail = errs.join('; ') || (typeof ev.result === 'string' && ev.result) || terminalReason || 'Claude run failed.'
              throw new Error(detail)
            }
            if (typeof ev.result === 'string' && ev.result) resultText = ev.result
          }
        }
      } catch (err) {
        deltaCoalescer.flushAll()
        if (abortController.signal.aborted || err?.code === 'ABORTED') {
          const e = new Error('Interrupted')
          e.code = 'ABORTED'
          throw e
        }
        await stderrTail?.awaitDrained?.()
        const tail = stderrTail?.excerpt?.(400)
        const baseMsg = err?.message || String(err)
        if (/--dangerously-skip-permissions cannot be used with root/i.test(tail || '')) {
          throw new Error('Claude Code refuses bypass permissions under root/sudo.')
        }
        throw new Error(tail && !baseMsg.includes(tail) ? `${baseMsg}\n${tail}` : baseMsg)
      } finally {
        watchdog.stop()
        deltaCoalescer.dispose()
        closeInput()
        try {
          q.close?.()
        } catch {
          /* ignore */
        }
        if (childPid) killProcessGroup(childPid, 1000)
      }

      return {
        text: (resultText || lastAssistantText || streamedText).trim(),
        sessionId: nextSessionId,
        providerMessageId: providerMessageId || undefined,
        changedFiles: [...changedFiles],
        usage: turnUsage,
        model: activeModel || undefined,
      }
    },

    async fork({ sessionId, upToMessageId }) {
      const sdk = await loadClaudeSdk()
      if (!sessionId) throw new Error('Cannot fork Claude session without a sessionId')
      // Omit `dir` so moved repositories still locate their original transcript (ClaudeAdapterV2 quirk).
      const res = await sdk.forkSession(sessionId, {
        ...(upToMessageId ? { upToMessageId } : {}),
      })
      return { sessionId: res.sessionId }
    },

    close() {
      for (const [, waiter] of pendingRequests) {
        waiter.resolve({ decision: 'cancel', cancelled: true })
      }
      pendingRequests.clear()
    },
  }
}

module.exports = { createClaudeRuntime }
