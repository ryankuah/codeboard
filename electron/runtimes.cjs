// Native long-lived agent runtimes:
// 1. Claude Agent SDK (@anthropic-ai/claude-agent-sdk) with streaming + forkSession({ upToMessageId })
// 2. Codex `codex app-server` JSON-RPC 2.0 daemon with streaming + thread/fork({ lastTurnId })
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const readline = require('node:readline')

function validCwd(planDir) {
  return planDir && fs.existsSync(planDir) ? planDir : os.homedir()
}

// ─── Claude Agent SDK Runtime ────────────────────────────────────────────────

let claudeSdkPromise = null
function loadClaudeSdk() {
  if (!claudeSdkPromise) {
    claudeSdkPromise = import('@anthropic-ai/claude-agent-sdk')
  }
  return claudeSdkPromise
}

function extractTextFromAssistantMessage(msg) {
  const content = msg?.message?.content ?? msg?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function extractEditedFilesFromAssistantMessage(msg) {
  const content = msg?.message?.content ?? msg?.content
  if (!Array.isArray(content)) return []
  const files = []
  for (const b of content) {
    if (!b || b.type !== 'tool_use') continue
    const name = String(b.name || '')
    if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
      const p = b.input?.file_path || b.input?.notebook_path || b.input?.path
      if (typeof p === 'string' && p.trim()) files.push(p.trim())
    }
  }
  return files
}

function createClaudeRuntime({ resolveCommand, envForCli }) {
  return {
    async runTurn({ message, planDir, sessionId, model, effort, readOnly, command, mcpConfig, onDelta, onFileChange, signal }) {
      const sdk = await loadClaudeSdk()
      const bin = resolveCommand('claude', command)
      const cwd = validCwd(planDir)
      const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : undefined
      const cleanEffort = typeof effort === 'string' && /^(low|medium|high|max)$/i.test(effort.trim())
        ? effort.trim().toLowerCase()
        : effort === 'xhigh'
          ? 'max'
          : undefined

      const abortController = new AbortController()
      if (signal) {
        if (signal.aborted) abortController.abort()
        else signal.addEventListener('abort', () => abortController.abort(), { once: true })
      }

      const mcpServers = mcpConfig?.mcpServerEntry ? { codeboard: mcpConfig.mcpServerEntry } : undefined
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
        abortController,
      }

      const q = sdk.query({ prompt: message, options })
      let nextSessionId = sessionId || ''
      let streamedText = ''
      let lastAssistantText = ''
      let resultText = ''
      let providerMessageId = ''
      const changedFiles = new Set()

      try {
        for await (const ev of q) {
          if (!ev || typeof ev !== 'object') continue
          if (typeof ev.session_id === 'string' && ev.session_id) nextSessionId = ev.session_id

          if (ev.type === 'stream_event') {
            const inner = ev.event
            if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
              streamedText += inner.delta.text
              onDelta?.(inner.delta.text)
            }
          } else if (ev.type === 'assistant') {
            if (typeof ev.uuid === 'string' && ev.uuid) providerMessageId = ev.uuid
            const txt = extractTextFromAssistantMessage(ev)
            if (txt) lastAssistantText = txt
            for (const f of extractEditedFilesFromAssistantMessage(ev)) {
              if (!changedFiles.has(f)) {
                changedFiles.add(f)
                onFileChange?.(f)
              }
            }
          } else if (ev.type === 'result') {
            if (ev.is_error) {
              const errMsg = Array.isArray(ev.errors) && ev.errors.length ? ev.errors.join('; ') : ev.result || 'Claude run failed.'
              throw new Error(String(errMsg))
            }
            if (typeof ev.result === 'string' && ev.result) resultText = ev.result
          }
        }
      } catch (err) {
        if (abortController.signal.aborted) {
          const e = new Error('Interrupted')
          e.code = 'ABORTED'
          throw e
        }
        throw err
      } finally {
        try {
          q.close?.()
        } catch {
          /* ignore */
        }
      }

      return {
        text: (resultText || lastAssistantText || streamedText).trim(),
        sessionId: nextSessionId,
        providerMessageId: providerMessageId || undefined,
        changedFiles: [...changedFiles],
      }
    },

    async fork({ sessionId, upToMessageId, planDir }) {
      const sdk = await loadClaudeSdk()
      if (!sessionId) throw new Error('Cannot fork Claude session without a sessionId')
      const res = await sdk.forkSession(sessionId, {
        ...(upToMessageId ? { upToMessageId } : {}),
        ...(planDir && fs.existsSync(planDir) ? { dir: planDir } : {}),
      })
      return { sessionId: res.sessionId }
    },

    close() {
      // Individual queries close on abort/completion.
    },
  }
}

// ─── Codex App-Server Runtime (JSON-RPC 2.0 over stdio) ──────────────────────

function createCodexAppServerRuntime({ resolveCommand, envForCli }) {
  let proc = null
  let rl = null
  let initialized = null
  let nextRpcId = 1
  const pendingRpc = new Map()
  /** Active turn handlers keyed by threadId -> turn state */
  const activeTurns = new Map()
  const loadedThreads = new Set()

  function resetProcess(reason) {
    if (rl) {
      try {
        rl.close()
      } catch {
        /* ignore */
      }
      rl = null
    }
    if (proc) {
      try {
        proc.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      proc = null
    }
    initialized = null
    loadedThreads.clear()
    for (const [, waiter] of pendingRpc) {
      waiter.reject(new Error(reason || 'Codex app-server disconnected'))
    }
    pendingRpc.clear()
    for (const [, turn] of activeTurns) {
      turn.reject(new Error(reason || 'Codex app-server disconnected'))
    }
    activeTurns.clear()
  }

  function sendRaw(obj) {
    if (!proc?.stdin?.writable) throw new Error('Codex app-server is not running')
    proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  function rpc(method, params) {
    const id = nextRpcId++
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject })
      try {
        sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
      } catch (e) {
        pendingRpc.delete(id)
        reject(e)
      }
    })
  }

  function notify(method, params) {
    sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const waiter = pendingRpc.get(msg.id)
      if (!waiter) return
      pendingRpc.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else waiter.resolve(msg.result)
      return
    }
    // Server-initiated request (e.g., approval request) → auto-accept for non-interactive coding mode
    if (msg.id !== undefined && msg.method) {
      try {
        sendRaw({ jsonrpc: '2.0', id: msg.id, result: { decision: 'accept' } })
      } catch {
        /* ignore */
      }
      return
    }
    // Server notification
    const { method, params } = msg
    if (!method || !params) return
    const threadId = params.threadId || params.thread?.id
    const turn = threadId ? activeTurns.get(threadId) : undefined
    if (!turn) return

    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      turn.text += params.delta
      turn.onDelta?.(params.delta)
    } else if (method === 'item/completed' && params.item) {
      const it = params.item
      if (it.type === 'agentMessage' && typeof it.text === 'string' && it.text) {
        turn.finalText = it.text
      } else if (it.type === 'fileChange' && Array.isArray(it.changes)) {
        for (const ch of it.changes) {
          if (typeof ch?.path === 'string' && !turn.changedFiles.has(ch.path)) {
            turn.changedFiles.add(ch.path)
            turn.onFileChange?.(ch.path)
          }
        }
      }
    } else if (method === 'turn/completed') {
      activeTurns.delete(threadId)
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
        })
      }
    }
  }

  async function ensureStarted(command) {
    if (initialized) return initialized
    initialized = (async () => {
      const bin = resolveCommand('codex', command)
      proc = spawn(bin, ['app-server'], {
        env: envForCli(),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      rl = readline.createInterface({ input: proc.stdout })
      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        try {
          handleMessage(JSON.parse(trimmed))
        } catch {
          /* ignore non-JSON log lines */
        }
      })
      proc.on('exit', (code, signal) => {
        resetProcess(`Codex app-server exited (${signal || code})`)
      })
      proc.on('error', (err) => {
        resetProcess(err.message)
      })
      await rpc('initialize', {
        clientInfo: { name: 'codeboard', version: '0.4.0' },
        capabilities: { experimentalApi: true },
      })
      notify('initialized', {})
    })()
    try {
      await initialized
    } catch (err) {
      resetProcess(err?.message)
      throw err
    }
  }

  function mcpConfigFor(mcpConfig) {
    if (!mcpConfig?.url || !mcpConfig?.token) return undefined
    return {
      mcp_servers: {
        codeboard: {
          url: mcpConfig.url,
          http_headers: { Authorization: `Bearer ${mcpConfig.token}` },
        },
      },
    }
  }

  return {
    async runTurn({ message, planDir, sessionId, model, effort, readOnly, command, mcpConfig, onDelta, onFileChange, signal }) {
      await ensureStarted(command)
      const cwd = validCwd(planDir)
      const cleanModel = model && model.trim() && model.trim() !== 'default' ? model.trim() : undefined
      const codexEffort = effort === 'max' ? 'xhigh' : effort || undefined
      const sandbox = readOnly ? 'read-only' : 'workspace-write'
      const config = mcpConfigFor(mcpConfig)

      let threadId = sessionId || ''
      if (!threadId) {
        const started = await rpc('thread/start', {
          cwd,
          sandbox,
          approvalPolicy: 'never',
          ...(cleanModel ? { model: cleanModel } : {}),
          ...(config ? { config } : {}),
        })
        threadId = started?.thread?.id || ''
        if (!threadId) throw new Error('Codex app-server did not return a thread id')
        loadedThreads.add(threadId)
      } else if (!loadedThreads.has(threadId)) {
        await rpc('thread/resume', {
          threadId,
          cwd,
          sandbox,
          approvalPolicy: 'never',
          ...(cleanModel ? { model: cleanModel } : {}),
          ...(config ? { config } : {}),
        })
        loadedThreads.add(threadId)
      }

      return new Promise((resolve, reject) => {
        const turnState = {
          turnId: '',
          text: '',
          finalText: '',
          changedFiles: new Set(),
          onDelta,
          onFileChange,
          resolve,
          reject,
        }
        activeTurns.set(threadId, turnState)

        const onAbort = () => {
          if (turnState.turnId) {
            void rpc('turn/interrupt', { threadId, turnId: turnState.turnId }).catch(() => {})
          }
          activeTurns.delete(threadId)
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

        rpc('turn/start', {
          threadId,
          input: [{ type: 'text', text: message }],
          cwd,
          ...(cleanModel ? { model: cleanModel } : {}),
          ...(codexEffort ? { effort: codexEffort } : {}),
        })
          .then((res) => {
            turnState.turnId = res?.turn?.id || ''
          })
          .catch((err) => {
            activeTurns.delete(threadId)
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
      const config = mcpConfigFor(mcpConfig)
      const res = await rpc('thread/fork', {
        threadId: sessionId,
        ...(lastTurnId ? { lastTurnId } : {}),
        cwd,
        sandbox,
        approvalPolicy: 'never',
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(config ? { config } : {}),
      })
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

module.exports = { createClaudeRuntime, createCodexAppServerRuntime }
