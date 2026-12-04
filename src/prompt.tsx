// A message box opened by right-clicking: on a card it asks about that node, on the empty board about the whole plan.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { ArrowUp, MessageSquare, Plus } from 'lucide-react'

/** Where the box opened. A box opened on a card follows it as the board moves. */
export type PromptAt = { node?: string; path?: string; x: number; y: number }

type Props = {
  at: PromptAt
  title: string
  /** Whether the message can describe a new node linked from this one. */
  canCreate: boolean
  create: boolean
  onCreate: (create: boolean) => void
  draft: string
  onDraft: (text: string) => void
  onSend: () => void
  onClose: () => void
}

const cardAt = (path?: string) => path ? document.querySelector('article[data-path="' + CSS.escape(path) + '"]') : null

export function Prompt({ at, title, canCreate, create, onCreate, draft, onDraft, onSend, onClose }: Props) {
  const box = useRef<HTMLFormElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const start = cardAt(at.path)?.getBoundingClientRect()
    // Where on the card it opened, as a share of the card, so it stays put through zooming too.
    const fx = start ? (at.x - start.left) / start.width : 0
    const fy = start ? (at.y - start.top) / start.height : 0
    let frame = 0
    const place = () => {
      const el = box.current
      if (!el) return
      let x = at.x, y = at.y
      const card = cardAt(at.path)?.getBoundingClientRect()
      if (start && card) { x = card.left + card.width * fx; y = card.top + card.height * fy }
      x = Math.max(8, Math.min(x, innerWidth - el.offsetWidth - 8))
      y = Math.max(8, Math.min(y, innerHeight - el.offsetHeight - 8))
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
      frame = requestAnimationFrame(place)
    }
    place()
    return () => cancelAnimationFrame(frame)
  }, [at])
  useEffect(() => { input.current?.focus() }, [at, create])
  useEffect(() => {
    const outside = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) onClose() }
    window.addEventListener('pointerdown', outside, true)
    return () => window.removeEventListener('pointerdown', outside, true)
  })
  const label = create ? 'New node linked from ' + title : title
  return <form ref={box} className="prompt" role="dialog" aria-label={'Ask about ' + title}
    onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() } }}
    onSubmit={e => { e.preventDefault(); onSend() }}>
    <div className="prompt-target"><MessageSquare size={12} /><span>{label}</span>
      {canCreate && <button type="button" className="prompt-mode" aria-pressed={create} title="Describe a new node linked from this one"
        onClick={() => onCreate(!create)}><Plus size={12} />New node</button>}
    </div>
    <div className="composer">
      <textarea ref={input} aria-label={'Message ' + title} value={draft} rows={2}
        placeholder={create ? 'Describe the new node…' : 'Ask a question or suggest a change…'}
        onChange={e => onDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onSend() }
        }} />
      <button className="send" title="Send" aria-label="Send" disabled={!draft.trim()}><ArrowUp size={17} /></button>
    </div>
  </form>
}
