// A chat column: the messages of one thread (or fork), reference chips, and its message box.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUp, Bot, Code2, FileText, GitBranch, Loader2, MessageSquare, Paperclip, PenTool, Square, X } from 'lucide-react'
import { htmlToPlainText, markdownBlocks, markdownToHtml } from '../core/html'
import type { Board, Card, Draft, Message, MessageRef, TaskStatus } from '../core/model'
import { runningTasksOf } from '../core/tasks'
import { cardKind, cardOf, isRunning, refCardKind, rootCards, threadPropsOf } from '../core/model'
import { cardRefOf } from './card-ref'
import { dragBlocks, overEmptyBoard } from './block-drag'
import { dropTargetAt, onComposerDrop, setNativeDrag, showDropHint } from './drop-targets'
import { createMessageEditor, editorState, inlineParts, insertRefs, readDraft, removeRef } from './message-editor'
import type { ComposerDrop, DropHit, DropPayload } from './drop-targets'
import { classifyDropContent } from '../core/drag'
import { renderCardIcon } from './card-registry'
import { ComposerAgentControls } from './connections'
import type { AgentControlProps } from './connections'
import { useSlashCommands } from './slash-commands'
import { RichBody } from './rich'
import { MessageTrace } from './trace'
import type { RequestResponseHandler } from './trace'

const EMPTY_FORKS: Card[] = []
const TASK_DONE_WORD: Record<TaskStatus, string> = { running: 'is running', completed: 'finished', failed: 'failed', cancelled: 'was stopped' }

/** Selected reply text as Markdown: a selection inside one code block stays a code block (so a terminal takes it). */
function selectionMarkdown(sel: Selection): string {
  const text = sel.toString().replace(/\n+$/, '')
  const el = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)
  const pre = el(sel.anchorNode)?.closest('pre')
  if (!text.trim() || !pre || pre !== el(sel.focusNode)?.closest('pre')) return ''
  const lang = /language-([\w+-]+)/.exec(pre.querySelector('code')?.className ?? '')?.[1] ?? ''
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  return `${fence}${lang}\n${text}\n${fence}`
}

export function Markdown({ text, boardId, codebasePath, className = '' }: { text: string; boardId: string; codebasePath?: string; className?: string }) {
  const html = useMemo(() => markdownToHtml(text), [text])
  return <RichBody boardId={boardId} codebasePath={codebasePath} html={html} className={className} />
}

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, table, .viz-block'

/** The passage a right-click points at: the selection inside `root`, else the block under the pointer. */
export function passageAt(root: HTMLElement, target: EventTarget | null): string {
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed && root.contains(sel.anchorNode) && root.contains(sel.focusNode)) {
    const text = sel.toString().trim()
    if (text) return text.slice(0, 1200)
  }
  const block = target instanceof Element ? target.closest(BLOCKS) : null
  const el = block && root.contains(block) ? block : root
  return (el as HTMLElement).innerText.trim().slice(0, 1200)
}

function refIcon(ref: MessageRef) {
  if (ref.kind === 'drawing') return <PenTool size={12} />
  const ck = refCardKind(ref)
  if (ck === 'thread') return <MessageSquare size={12} />
  return renderCardIcon(ck, 12)
}

/**
 * Focus an input as soon as it can take focus. A new board card stays hidden until it's been measured,
 * so the first tries can fail.
 */
export function focusSoon(ref: React.RefObject<HTMLElement | null>): () => void {
  let tries = 0
  let raf = 0
  const attempt = () => {
    const el = ref.current
    if (!el) return
    el.focus({ preventScroll: true })
    if (document.activeElement !== el && tries++ < 30) raf = requestAnimationFrame(attempt)
  }
  attempt()
  return () => cancelAnimationFrame(raf)
}

export const CODEBOARD_DRAG_MIME = 'application/x-codeboard-drag'

/** Drag payload for text selected in a chat and dragged out onto the board (it lands as a fork). */
export type DragTurnPayload = {
  kind: 'codeboard-turn'
  threadId: string
  messageId: string
  quote: string
}

/** Ask about selected content in a non-chat card. */
export function CardQuestionPrompt({
  x,
  y,
  quote,
  onSubmit,
  onClose,
}: {
  x: number
  y: number
  quote: string
  onSubmit(text: string): void
  onClose(): void
}) {
  const [text, setText] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const plainQuote = useMemo(() => htmlToPlainText(markdownToHtml(quote)), [quote])

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
    const down = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) onCloseRef.current()
    }
    window.addEventListener('pointerdown', down, true)
    return () => window.removeEventListener('pointerdown', down, true)
  }, [])

  const width = 360
  const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
  const top = Math.max(8, Math.min(y + 6, window.innerHeight - 170))

  return createPortal(
    <div
      ref={boxRef}
      className="fork-prompt nodrag nowheel"
      role="dialog"
      aria-label="Ask about this"
      style={{ left, top, width }}
      // Rendered from inside board cards: keep keys and clicks from reaching React Flow's node handlers.
      onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <div className="fork-prompt-head">
        <GitBranch size={12} /> Ask about this
      </div>
      <blockquote className="fork-prompt-quote">{plainQuote}</blockquote>
      <textarea
        ref={inputRef}
        rows={2}
        aria-label="Question"
        placeholder="Ask about it… (Enter to open attached thread)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onClose()
            return
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            e.stopPropagation()
            if (text.trim()) onSubmit(text.trim())
          }
        }}
      />
    </div>,
    document.body,
  )
}

export type ChatActions = {
  send(text: string, refs?: MessageRef[], steerReplyId?: string, skillPath?: string): Promise<boolean>
  newThread(): void
  clear(done: () => void): void
  toggleHistory(): void
  saveDraft(draft?: Draft): void
  resumeQueue(): void
  removeQueued(id: string): void
  retry(replyId: string): void
  cancel(replyId: string): void
  respondRequest?: RequestResponseHandler
  /** Right-click opens a fork in the side panel with the passage quoted. */
  onRightClickFork?(message: Message, passage: string): void
  /** Picked blocks of a reply were dragged out and let go over empty board at this screen point. */
  dropBlock?(message: Message, quote: string, point: { x: number; y: number }): void
  openFork?(forkId: string): void
  openRef?(ref: MessageRef): void
}

/** Blocks picked in one reply (a heading picks its whole section), with their Markdown. */
type BlockPick = { msgId: string; ids: string[]; md: string }

// Clicking these does their own thing instead of picking the block they sit in.
const INTERACTIVE = 'a, button, input, textarea, select, video, iframe, summary, [contenteditable="true"]'

function ForkLinks({ forks, actions }: { forks?: Card[]; actions: ChatActions }) {
  return forks?.map((f) => (
    <button key={f.id} type="button" className="chip fork-chip" title="Jump to fork" onClick={() => actions.openFork?.(f.id)}>
      <GitBranch size={12} /> {f.title}
    </button>
  ))
}

function Reply({
  m,
  hideHistory,
  threadId,
  board,
  boardId,
  codebasePath,
  actions,
  forks,
  pick,
  onPick,
}: {
  m: Message
  hideHistory?: boolean
  threadId: string
  board?: Board
  boardId: string
  codebasePath?: string
  actions: ChatActions
  forks: Card[]
  /** Blocks picked in this reply, if any. */
  pick: BlockPick | null
  onPick(pick: BlockPick | null): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { html, blocks } = useMemo(() => markdownBlocks(m.text), [m.text])
  // Cards the agent made in this reply that are still on the board.
  const createdCards = useMemo(
    () => (m.createdCards ?? []).map((id) => (board ? cardOf(board, id) : undefined)).filter((c): c is Card => Boolean(c && !c.archived)),
    [m.createdCards, board],
  )
  const openCard = (id: string) => {
    const c = board ? cardOf(board, id) : undefined
    actions.openRef?.(c ? cardRefOf(c) : { kind: 'card', id, title: '' })
  }
  const [ring, setRing] = useState<{ top: number; height: number } | null>(null)
  // A drag ends with a click; it shouldn't pick whatever the pointer was let go over.
  const justDragged = useRef(false)
  const pickKey = pick?.ids.join(',') ?? ''

  const pickedEls = (): HTMLElement[] => {
    const body = ref.current
    if (!body || !pick) return []
    return pick.ids.map((id) => body.querySelector<HTMLElement>(`[data-block="${CSS.escape(id)}"]`)).filter((el): el is HTMLElement => Boolean(el))
  }

  // Ring the picked blocks, like a selected card.
  useLayoutEffect(() => {
    const body = ref.current
    if (!body || !pickKey) {
      setRing(null)
      return
    }
    const els = pickedEls()
    for (const el of els) el.classList.add('block-picked')
    const measure = () => {
      const list = pickedEls()
      if (!list.length) return setRing(null)
      const br = body.getBoundingClientRect()
      const scale = br.width / (body.offsetWidth || br.width) || 1
      const top = Math.min(...list.map((el) => el.getBoundingClientRect().top))
      const bottom = Math.max(...list.map((el) => el.getBoundingClientRect().bottom))
      setRing({ top: (top - br.top) / scale, height: (bottom - top) / scale })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(body)
    return () => {
      ro.disconnect()
      for (const el of els) el.classList.remove('block-picked')
    }
  }, [pickKey, html])

  if (m.status === 'running') {
    return (
      <div className="msg agent running" role="status" data-msg-id={m.id}>
        <MessageTrace
          message={m}
          hideHistory={hideHistory}
          boardId={boardId}
          codebasePath={codebasePath}
          onRespondRequest={actions.respondRequest}
        >
          {m.text && (
            <div className="msg-body streaming">
              <RichBody boardId={boardId} codebasePath={codebasePath} html={html} onOpenCard={openCard} />
            </div>
          )}
        </MessageTrace>
        <div className="msg-working">
          <Loader2 size={13} className="spin" aria-hidden="true" />
          {m.items?.some((item) => item.kind === 'request' && item.status === 'pending') ? 'Waiting for input' : 'Working…'}
        </div>
      </div>
    )
  }
  if (m.status) {
    return (
      <div className="msg agent failed" data-msg-id={m.id}>
        <MessageTrace message={m} hideHistory={hideHistory} boardId={boardId} codebasePath={codebasePath} onRespondRequest={actions.respondRequest} />
        {m.text && <div className="msg-body"><RichBody boardId={boardId} codebasePath={codebasePath} html={html} onOpenCard={openCard} /></div>}
        <div className="failed-row">
          <span>{m.status === 'cancelled' ? 'Stopped.' : m.error || 'The agent failed.'}</span>
          <button type="button" className="linkish" disabled={isRunning(board && cardOf(board, threadId))} onClick={() => actions.retry(m.id)}>
            Retry
          </button>
        </div>
      </div>
    )
  }

  const blockAt = (target: EventTarget | null) => {
    const el = target instanceof Element ? target.closest<HTMLElement>('[data-block]') : null
    return el && ref.current?.contains(el) ? el : null
  }
  const onPicked = (target: EventTarget | null) => {
    const el = blockAt(target)
    return Boolean(el && pick?.ids.includes(el.dataset.block!))
  }
  const textSelected = () => {
    const sel = window.getSelection()
    return Boolean(sel && !sel.isCollapsed && ref.current?.contains(sel.anchorNode))
  }
  const isInteractive = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest(INTERACTIVE))
  const canLift = (e: React.PointerEvent | React.MouseEvent) =>
    e.button === 0 && Boolean(actions.dropBlock) && !textSelected() && onPicked(e.target) && !isInteractive(e.target)

  return (
    <div className="msg agent" data-msg-id={m.id}>
      <MessageTrace message={m} hideHistory={hideHistory} boardId={boardId} codebasePath={codebasePath} onRespondRequest={actions.respondRequest} />
      <div
        ref={ref}
        className="msg-body"
        // Click a block to pick it (a heading picks its section); press on a picked block and drag to lift it out.
        onClick={(e) => {
          if (justDragged.current) {
            justDragged.current = false
            return
          }
          if (e.button !== 0 || textSelected() || isInteractive(e.target)) return
          const el = blockAt(e.target)
          const block = el ? blocks[el.dataset.block!] : undefined
          onPick(block ? { msgId: m.id, ids: block.ids, md: block.md } : null)
        }}
        onMouseDown={(e) => {
          // Pressing a picked block moves it rather than starting a text selection (a double or triple
          // click still selects words or the paragraph).
          if (e.detail <= 1 && canLift(e)) e.preventDefault()
        }}
        onPointerDown={(e) => {
          if (!canLift(e) || !pick || !ref.current) return
          const quote = pick.md
          // Over a card that takes it (a doc, a terminal, another thread…) it goes in there; over empty board it lands.
          const payload: DropPayload = { kind: 'content', content: classifyDropContent(quote), fromThreadId: threadId }
          let hit: DropHit | null = null
          const hitAt = (x: number, y: number) => (hit = dropTargetAt(x, y, payload, { exclude: new Set([threadId]) }))
          dragBlocks(
            { x: e.clientX, y: e.clientY },
            {
              blocks: pickedEls,
              body: ref.current,
              canDrop: (x, y) => {
                showDropHint(hitAt(x, y))
                return Boolean(hit) || overEmptyBoard(x, y)
              },
              onDrop: (x, y) => {
                onPick(null)
                const into = hitAt(x, y)
                showDropHint(null)
                if (into) void into.target.drop(payload, { x, y })
                else actions.dropBlock?.(m, quote, { x, y })
              },
              onEnd: (moved) => {
                showDropHint(null)
                // Swallow only the click that ends this drag (it fires right after the release, if over the reply);
                // a drop elsewhere gets no click, and the next real click must still pick.
                if (!moved) return
                justDragged.current = true
                window.setTimeout(() => (justDragged.current = false), 0)
              },
            },
          )
        }}
        onContextMenu={(e) => {
          if (!actions.onRightClickFork || !ref.current) return
          e.preventDefault()
          e.stopPropagation()
          // The picked blocks, else selected text, else the block under the pointer.
          const el = blockAt(e.target)
          const passage =
            pick && onPicked(e.target)
              ? pick.md
              : !textSelected() && el && blocks[el.dataset.block!]
                ? blocks[el.dataset.block!].md
                : passageAt(ref.current, e.target)
          actions.onRightClickFork(m, passage)
        }}
      >
        <RichBody boardId={boardId} codebasePath={codebasePath} html={html} onOpenCard={openCard} />
        {ring && <div className="block-ring" style={{ top: ring.top - 5, height: ring.height + 10 }} aria-hidden="true" />}
      </div>
      {createdCards.length > 0 && (
        <div className="created-cards" aria-label="Cards made in this reply">
          {createdCards.map((c) => (
            <button key={c.id} type="button" className="chip created-card-chip" title={`Open ${c.title} on the board`} onClick={() => openCard(c.id)}>
              {renderCardIcon(cardKind(c), 12)}
              <span>{c.title}</span>
            </button>
          ))}
        </div>
      )}
      {m.changedFiles && m.changedFiles.length > 0 && (
        <div className="changed-files" aria-label="Changed files">
          <span className="changed-files-label">Edited:</span>
          {m.changedFiles.map((f) => (
            <span key={f} className="changed-file-chip" title={f}>
              {f.split('/').pop() || f}
            </span>
          ))}
        </div>
      )}
      {m.wroteArtifact && (
        <span className="chip">
          {m.wroteArtifactKind === 'html' ? (
            <>
              <Code2 size={12} /> Wrote the HTML element
            </>
          ) : (
            <>
              <FileText size={12} /> Wrote the document
            </>
          )}
        </span>
      )}
      <ForkLinks forks={forks} actions={actions} />
    </div>
  )
}

export function Chat({
  thread,
  board,
  boardId,
  codebasePath,
  forks = EMPTY_FORKS,
  actions,
  agentControls,
  head,
  initialRefs,
  onConsumedInitialRefs,
  autoFocus,
  active,
  label,
  scrollClassName = '',
}: {
  thread: Card
  board?: Board
  boardId: string
  codebasePath?: string
  /** Forks made directly from this thread. */
  forks?: Card[]
  actions: ChatActions
  agentControls?: AgentControlProps
  head?: React.ReactNode
  initialRefs?: MessageRef[]
  onConsumedInitialRefs?(): void
  autoFocus?: boolean
  active: boolean
  label: string
  /** Extra classes for the message list (board cards use React Flow's nodrag / nowheel). */
  scrollClassName?: string
}) {
  const tp = threadPropsOf(thread)
  // Tasks this thread delegated that are still running, once its own turn is done.
  const waitingOn = useMemo(
    () => (board && !tp.messages.some((m) => m.status === 'running') ? runningTasksOf(board, thread.id) : EMPTY_FORKS),
    [board, thread.id, tp.messages],
  )
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pick, setPick] = useState<BlockPick | null>(null)
  const [drop, setDrop] = useState<ComposerDrop>()
  const box = useRef<HTMLDivElement>(null)
  const editor = useRef<ReturnType<typeof createMessageEditor> | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const running = tp.messages.find((m) => m.status === 'running')
  const busy = Boolean(running)
  const count = tp.messages.length
  const refs = tp.draft?.refs ?? []
  const submitting = useRef(false)
  const replaceDraft = (text: string) => {
    const draft = text ? { text } : undefined
    editor.current?.updateState(editorState(draft))
    actions.saveDraft(draft)
    editor.current?.focus()
  }
  const provider = tp.agentConnection?.provider ?? agentControls?.connections.find(c => c.id === agentControls.activeId)?.provider ?? 'codex'
  const lastReply = useMemo(() => {
    for (let i = tp.messages.length - 1; i >= 0; i--) {
      const m = tp.messages[i]
      if (m.role === 'agent' && m.text.trim() && m.status !== 'running') return m
    }
  }, [tp.messages])
  const commands = useSlashCommands(box, boardId, provider, active, { stop: busy, fork: Boolean(lastReply) }, tp.draft?.text ?? '', replaceDraft, (key) => {
    if (key === 'clear') {
      actions.clear(() => replaceDraft(''))
      return
    }
    replaceDraft('')
    if (key === 'attach') setPickerOpen(true)
    if (key === 'history') actions.toggleHistory()
    if (key === 'stop' && running) actions.cancel(running.id)
    if (key === 'new') actions.newThread()
    if (key === 'fork' && lastReply) actions.onRightClickFork?.(lastReply, lastReply.text)
  })
  const send = async (steer = false) => {
    const view = editor.current
    if (!view || submitting.current) return
    const doc = view.state.doc
    const draft = readDraft(doc)
    if (!draft.text.trim()) return
    submitting.current = true
    try {
      const command = await commands.submit()
      if (command.handled) return
      const accepted = await actions.send(draft.text, draft.refs, steer ? running?.id : undefined, command.path)
      if (accepted && editor.current === view && view.state.doc === doc) {
        view.updateState(editorState())
        actions.saveDraft()
        if (view.dom.closest('.rf-card.active')) view.focus()
      }
    } finally {
      submitting.current = false
    }
  }
  // Keep the editor and selection stable across streamed updates, toolbar clicks and card drags.
  const latest = useRef({ board, actions, send, commands })
  latest.current = { board, actions, send, commands }
  useLayoutEffect(() => {
    if (!box.current) return
    const view = createMessageEditor(box.current, tp.draft, {
      board: () => latest.current.board,
      change: (draft) => latest.current.actions.saveDraft(draft.text.trim() || draft.refs?.length ? draft : undefined),
      commandKey: (e) => latest.current.commands.key(e),
      send: (steer) => void latest.current.send(steer),
    })
    editor.current = view
    return () => {
      editor.current = null
      view.destroy()
    }
  }, [thread.id])

  useEffect(() => onComposerDrop(thread.id, setDrop), [thread.id])
  useLayoutEffect(() => {
    const view = editor.current
    if (!view) return
    if (initialRefs?.length) {
      insertRefs(view, initialRefs.filter((r) => !refs.some((old) => old.kind === r.kind && old.id === r.id)))
      onConsumedInitialRefs?.()
    }
    if (drop) {
      if (drop.text) {
        const end = view.state.doc.content.size
        view.dispatch(view.state.tr.insertText((end ? '\n\n' : '') + drop.text, end).scrollIntoView())
        view.focus()
      }
      if (drop.refs) insertRefs(view, drop.refs, drop.point)
      setDrop(undefined)
    }
  }, [initialRefs, drop])

  const following = useRef(true)
  const lastBottom = useRef(0)
  const followReply = () => {
    const el = scroll.current
    if (!el || !following.current) return
    const bottom = el.scrollHeight - el.clientHeight
    // A streamed update can arrive before Chromium dispatches a pending manual scroll event.
    if (el.scrollTop < Math.min(lastBottom.current, bottom) - 32) {
      following.current = false
      return
    }
    el.scrollTop = bottom
    lastBottom.current = el.scrollTop
  }
  useLayoutEffect(() => {
    following.current = true
    lastBottom.current = 0
  }, [count, thread.id])
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    const observer = new ResizeObserver(followReply)
    observer.observe(el)
    if (el.lastElementChild) observer.observe(el.lastElementChild)
    return () => observer.disconnect()
  }, [count, thread.id, busy])
  useLayoutEffect(followReply, [tp.messages, thread.id])

  useEffect(() => {
    if (autoFocus && active && editor.current) return focusSoon({ current: editor.current.dom })
  }, [autoFocus, active])

  useEffect(() => {
    if (!active) setPickerOpen(false)
  }, [active])

  // Picked blocks stay picked until you press somewhere else, or Esc. ⌘C copies them as Markdown.
  useEffect(() => {
    if (!pick) return
    const down = (e: PointerEvent) => {
      const t = e.target instanceof Element ? e.target : null
      const block = t?.closest<HTMLElement>('[data-block]')
      const msg = block?.closest<HTMLElement>('[data-msg-id]')
      if (block && msg?.dataset.msgId === pick.msgId && pick.ids.includes(block.dataset.block!) && scroll.current?.contains(msg)) return
      setPick(null)
    }
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (e.key === 'Escape') {
        // Esc lets go of the blocks first (or, mid-drag, puts them back); the next Esc deselects the card.
        if (document.documentElement.classList.contains('block-dragging')) return
        e.preventDefault()
        e.stopPropagation()
        setPick(null)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed) return
        e.preventDefault()
        void navigator.clipboard?.writeText(pick.md)
      }
    }
    // Selecting text lets go of the blocks, so the selection can be dragged out as before.
    const selected = () => {
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && scroll.current?.contains(sel.anchorNode)) setPick(null)
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key, true)
    document.addEventListener('selectionchange', selected)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key, true)
      document.removeEventListener('selectionchange', selected)
    }
  }, [pick])

  useEffect(() => {
    if (!pickerOpen || !active) return
    const down = (e: MouseEvent) => {
      if (!pickerRef.current?.contains(e.target as Node)) setPickerOpen(false)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setPickerOpen(false)
      }
    }
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('keydown', key, true)
    }
  }, [pickerOpen, active])

  const forksByMessage = useMemo(() => {
    const map = new Map<string, Card[]>()
    for (const f of forks) {
      const mid = threadPropsOf(f).forkOf?.messageId
      if (!mid) continue
      const list = map.get(mid)
      if (list) list.push(f)
      else map.set(mid, [f])
    }
    return map
  }, [forks])

  const candidates = useMemo<MessageRef[]>(() => {
    if (!board) return []
    const out: MessageRef[] = []
    for (const c of rootCards(board)) {
      if (c.id === thread.id) continue
      out.push(cardRefOf(c))
    }
    return out
  }, [board, thread.id])

  const refButton = (r: MessageRef, i: number) => (
    <button key={i} type="button" className="ref-pill" onClick={() => actions.openRef?.(r)} title={`Open ${r.title}`}>
      {refIcon(r)}<span>{r.title}</span>
    </button>
  )

  return (
    <section className="chat" aria-label={label}>
      {head}
      <div
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
          if (following.current) lastBottom.current = el.scrollTop
        }}
        className={`chat-scroll${scrollClassName ? ` ${scrollClassName}` : ''}`}
        onDragStart={(e) => {
          // Dragging selected reply text carries where it came from, so dropping it on the board forks there.
          const sel = window.getSelection()
          const text = sel && !sel.isCollapsed ? sel.toString().trim() : ''
          const anchor = sel?.anchorNode
          const anchorEl = anchor instanceof Element ? anchor : anchor?.parentElement
          const msgEl = anchorEl?.closest<HTMLElement>('[data-msg-id]')
          if (!text || !msgEl || !e.currentTarget.contains(msgEl)) return
          const payload: DragTurnPayload = { kind: 'codeboard-turn', threadId: thread.id, messageId: msgEl.dataset.msgId!, quote: text.slice(0, 1200) }
          e.dataTransfer.setData(CODEBOARD_DRAG_MIME, JSON.stringify(payload))
          e.dataTransfer.effectAllowed = 'copy'
          // Over cards, dragover can't read the data: say what this drag carries so docs, terminals… can take it.
          setNativeDrag({ kind: 'content', content: classifyDropContent(selectionMarkdown(sel!) || text), fromThreadId: thread.id })
        }}
        onDragEnd={() => {
          setNativeDrag(null)
          showDropHint(null)
        }}
      >
        {!count && <p className="empty pad">Ask anything.</p>}
        {tp.messages.map((m, i) =>
          m.role === 'user' && m.wake ? (
            // Codeboard's own message: delegated tasks that finished woke this thread.
            <div key={m.id} className="msg wake" data-msg-id={m.id} role="note" data-turn-of={tp.messages[i + 1]?.role === 'agent' ? tp.messages[i + 1].id : undefined}>
              <Bot size={12} className="wake-icon" />
              <span className="wake-text">
                {m.wake.tasks.map((t, k) => (
                  <React.Fragment key={t.id}>
                    {k > 0 && ', '}
                    <button type="button" className="linkish" onClick={() => actions.openRef?.({ kind: 'card', id: t.id, title: t.title })}>
                      {t.title}
                    </button>{' '}
                    {TASK_DONE_WORD[t.status]}
                  </React.Fragment>
                ))}
              </span>
            </div>
          ) : m.role === 'user' ? (
            // A turn is a message and its reply.
            <div key={m.id} className="msg user" data-msg-id={m.id} data-turn-of={tp.messages[i + 1]?.role === 'agent' ? tp.messages[i + 1].id : undefined}>
              {m.refs?.some((r) => r.offset === undefined) && (
                <div className="msg-refs">{m.refs.filter((r) => r.offset === undefined).map(refButton)}</div>
              )}
              {m.quote && <blockquote className="msg-quote">{m.quote}</blockquote>}
              <p>{inlineParts(m).map((part, i) => typeof part === 'string' ? part : refButton(part, i))}</p>
              <ForkLinks forks={forksByMessage.get(m.id)} actions={actions} />
            </div>
          ) : (
            <Reply
              key={m.id}
              m={m}
              hideHistory={tp.hideWorkHistory}
              threadId={thread.id}
              board={board}
              boardId={boardId}
              codebasePath={codebasePath}
              actions={actions}
              forks={forksByMessage.get(m.id) ?? EMPTY_FORKS}
              pick={pick?.msgId === m.id ? pick : null}
              onPick={setPick}
            />
          ),
        )}
        {waitingOn.length > 0 && (
          <div className="msg-waiting" role="status">
            <Loader2 size={12} className="spin" />
            <span>
              Waiting on {waitingOn.length} task{waitingOn.length === 1 ? '' : 's'}:{' '}
              {waitingOn.map((t, k) => (
                <React.Fragment key={t.id}>
                  {k > 0 && ', '}
                  <button type="button" className="linkish" onClick={() => actions.openRef?.({ kind: 'card', id: t.id, title: t.title })}>
                    {t.title}
                  </button>
                </React.Fragment>
              ))}
            </span>
          </div>
        )}
      </div>
      {Boolean(tp.queue?.length) && (
        <div className="message-queue nowheel nodrag" aria-label="Queued messages">
          {tp.queue?.map((entry, i) => (
            <div className="queued-message" key={entry.id}>
              <span>Queued</span>
              <span title={entry.text}>{entry.text}</span>
              {!busy && !i && <button type="button" className="linkish" onClick={actions.resumeQueue}>Resume</button>}
              <button type="button" className="iconbtn" aria-label="Remove queued message" onClick={() => actions.removeQueued(entry.id)}>
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      <form
        className="composer nodrag"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        {commands.menu}
        <div ref={box} className={`composer-input-row${refs.length ? ' composer-refs' : ''}`} data-placeholder={tp.draft ? undefined : busy ? 'Queue a message or steer…' : 'Reply…'} />
        <div className="composer-bar">
          {board && (
            <div className="ref-anchor" ref={pickerRef}>
              <button
                type="button"
                className="iconbtn"
                aria-label="Add reference"
                title="Reference board elements or threads"
                onClick={() => setPickerOpen((o) => !o)}
              >
                <Paperclip size={15} />
              </button>
              {pickerOpen && (
                <div className="ref-picker" role="menu" aria-label="Reference elements">
                  <div className="ref-picker-head">Reference on board</div>
                  {!candidates.length && <div className="ref-picker-empty">No other elements or threads yet.</div>}
                  {candidates.map((c) => {
                    const active = refs.some((r) => r.kind === c.kind && r.id === c.id)
                    return (
                      <button
                        key={`${c.kind}:${c.id}`}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={active}
                        className={active ? 'on' : ''}
                        onClick={() => {
                          const view = editor.current
                          if (view) active ? removeRef(view, c) : insertRefs(view, [c])
                          setPickerOpen(false)
                        }}
                      >
                        {refIcon(c)}
                        <span className="ref-picker-label">{c.title}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}
          <span className="grow" />
          {agentControls && <ComposerAgentControls {...agentControls} />}
          {running && (
            <>
              <button type="button" className="turn-action" title="Steer the current turn (⌘Enter)" disabled={!tp.draft} onClick={() => void send(true)}>Steer</button>
              <button type="button" className="send stop-turn" aria-label="Stop turn" title="Stop turn" onClick={() => actions.cancel(running.id)}>
                <Square size={11} fill="currentColor" />
              </button>
            </>
          )}
          <button type="submit" className={busy ? 'turn-action' : 'send'} aria-label={busy ? 'Queue message' : 'Send'} disabled={!tp.draft}>
            {busy ? 'Queue' : <ArrowUp size={16} />}
          </button>
        </div>
      </form>
    </section>
  )
}
