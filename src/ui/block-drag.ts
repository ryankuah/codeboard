// Dragging picked blocks out of a reply. A copy of the blocks follows the pointer (drawn at the board's zoom)
// while the originals stay dimmed in place. Let go over empty board and they land there; let go anywhere
// else and the copy slides back to where it came from.

const START_AFTER_PX = 4
const RETURN_MS = 200
const PAD = 10

/** Is this screen point over empty board (not over a card, a toolbar or a menu)? */
export function overEmptyBoard(x: number, y: number): boolean {
  const el = document.elementFromPoint(x, y)
  return Boolean(el?.closest('.react-flow') && !el.closest('.react-flow__node'))
}

/** A copy of the blocks for dragging; list items are put back into a list of the same kind. */
function copyBlocks(els: HTMLElement[]): HTMLElement {
  const inner = document.createElement('div')
  inner.className = 'rich-body'
  let list: HTMLElement | null = null
  let listOf: Element | null = null
  for (const el of els) {
    const copy = el.cloneNode(true) as HTMLElement
    for (const tagged of [copy, ...Array.from(copy.querySelectorAll<HTMLElement>('[data-block]'))]) tagged.removeAttribute('data-block')
    copy.classList.remove('block-picked', 'block-lifted')
    const parent = el.parentElement
    if (el.tagName === 'LI' && parent) {
      if (listOf !== parent) {
        list = document.createElement(parent.tagName.toLowerCase())
        if (parent.className) list.className = parent.className
        const type = parent.getAttribute('data-type')
        if (type) list.setAttribute('data-type', type)
        if (parent.tagName === 'OL') list.setAttribute('start', String(Array.from(parent.children).indexOf(el) + Number(parent.getAttribute('start') || 1)))
        inner.appendChild(list)
        listOf = parent
      }
      list!.appendChild(copy)
    } else {
      list = null
      listOf = null
      inner.appendChild(copy)
    }
  }
  return inner
}

/**
 * Start watching a press on picked blocks. Nothing happens until the pointer moves a few pixels; then the
 * copy lifts and follows it. `onEnd(moved)` runs when the press ends either way.
 */
export function dragBlocks(
  start: { x: number; y: number },
  opts: {
    blocks(): HTMLElement[]
    /** The reply body the blocks sit in: sets the copy's width, zoom and text style. */
    body: HTMLElement
    canDrop(x: number, y: number): boolean
    onDrop(x: number, y: number): void
    onEnd(moved: boolean): void
  },
): void {
  let ghost: HTMLDivElement | null = null
  let lifted: HTMLElement[] = []
  let scale = 1

  const lift = () => {
    lifted = opts.blocks()
    if (!lifted.length) return
    const body = opts.body
    const br = body.getBoundingClientRect()
    scale = br.width / (body.offsetWidth || br.width) || 1
    const top = Math.min(...lifted.map((el) => el.getBoundingClientRect().top))
    const style = getComputedStyle(lifted[0].closest('.rich-body') ?? body)
    ghost = document.createElement('div')
    ghost.className = 'block-ghost'
    ghost.setAttribute('aria-hidden', 'true')
    Object.assign(ghost.style, {
      left: `${br.left - PAD * scale}px`,
      top: `${top - PAD * scale}px`,
      width: `${body.offsetWidth + PAD * 2}px`,
      padding: `${PAD}px`,
      transform: `scale(${scale})`,
      fontSize: style.fontSize,
      lineHeight: style.lineHeight,
      fontFamily: style.fontFamily,
      color: style.color,
    })
    ghost.appendChild(copyBlocks(lifted))
    document.body.appendChild(ghost)
    for (const el of lifted) el.classList.add('block-lifted')
    document.documentElement.classList.add('block-dragging')
  }

  const place = (x: number, y: number) => {
    if (!ghost) return
    ghost.style.transform = `translate(${x - start.x}px, ${y - start.y}px) scale(${scale})`
    ghost.classList.toggle('out', opts.canDrop(x, y))
  }

  const cleanup = () => {
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
    window.removeEventListener('pointercancel', onCancel, true)
    window.removeEventListener('keydown', onKey, true)
    document.documentElement.classList.remove('block-dragging')
  }

  const settle = (dropped: boolean) => {
    const g = ghost
    const els = lifted
    const done = () => {
      g?.remove()
      for (const el of els) el.classList.remove('block-lifted')
    }
    if (!g || dropped) return done()
    // Not dragged out: slide back to where the blocks are.
    g.classList.remove('out')
    g.classList.add('returning')
    g.style.transition = `transform ${RETURN_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity ${RETURN_MS}ms`
    g.style.transform = `translate(0px, 0px) scale(${scale})`
    window.setTimeout(done, RETURN_MS + 20)
  }

  const onMove = (e: PointerEvent) => {
    if (!ghost) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < START_AFTER_PX) return
      lift()
      if (!ghost) return
    }
    e.preventDefault()
    place(e.clientX, e.clientY)
  }

  const onUp = (e: PointerEvent) => {
    cleanup()
    const moved = Boolean(ghost)
    const out = moved && opts.canDrop(e.clientX, e.clientY)
    settle(out)
    if (out) opts.onDrop(e.clientX, e.clientY)
    opts.onEnd(moved)
  }

  const onCancel = () => {
    cleanup()
    const moved = Boolean(ghost)
    settle(false)
    opts.onEnd(moved)
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !ghost) return
    e.preventDefault()
    e.stopPropagation()
    onCancel()
  }

  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('pointerup', onUp, true)
  window.addEventListener('pointercancel', onCancel, true)
  window.addEventListener('keydown', onKey, true)
}
