// One map of the plan. Zoom only magnifies: every card has fixed content and a fixed size, and the tree
// changes only when the plan changes or you open or close a branch.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Boxes, ChevronDown, ChevronRight, Gamepad2, House, Link2, Minus, Package, Plus, Scan, Server } from 'lucide-react'
import { childrenOf, conflictsOf, pathTo, readingOf, readyOf, rootOf, subtree, usedBy } from './model'
import { Activity, NewNode, NodeChat } from './nodechat'
import type { AskAt } from './nodechat'
import type { Area, Item, Project } from './model'
import { NodeText } from './text'

// ─── State of a node ────────────────────────────────────────────────────────

export type Tone = 'amber' | 'blue' | 'green' | 'idle'
export type NodeInfo = {
  tone: Tone
  needs: number
  reading: number
  ready: number
}

export function nodeInfo(p: Project, ids: Set<string>): NodeInfo {
  const root = rootOf(p)?.id ?? ''
  const needs = conflictsOf(p).filter((f) => ids.has(f.turn?.node ?? root)).length
  const reading = readingOf(p).filter((f) => ids.has(f.create?.under ?? f.here ?? root)).length
  const ready = readyOf(p).filter((f) => ids.has(f.turn?.node ?? root)).length
  const tone: Tone = needs ? 'amber' : reading ? 'blue' : ready ? 'green' : 'idle'
  return { tone, needs, reading, ready }
}

// ─── Layout ─────────────────────────────────────────────────────────────────

type Box = { x: number; y: number; w: number; h: number }
type Cam = { x: number; y: number; k: number }
const W = 300
const GAP_X = 76
const GAP_Y = 18
const SHARED_GAP = 90
const MIN_K = 0.25
const MAX_K = 1.5
const FAR_IN = 0.33
const FAR_OUT = 0.38

function elbow(x1: number, y1: number, x2: number, y2: number, mx: number) {
  if (Math.abs(y2 - y1) < 1) return `M${x1} ${y1} L${x2} ${y2}`
  const r = Math.min(10, Math.abs(y2 - y1) / 2, Math.abs(mx - x1), Math.abs(x2 - mx))
  const dy = y2 > y1 ? 1 : -1
  return `M${x1} ${y1} L${mx - r} ${y1} Q${mx} ${y1} ${mx} ${y1 + dy * r} L${mx} ${y2 - dy * r} Q${mx} ${y2} ${mx + r} ${y2} L${x2} ${y2}`
}

const estimate = (a: Area) => 46 + (a.items?.length ?? 0) * 23

function layout(p: Project, open: Set<string>, heights: Map<string, number>) {
  const boxes = new Map<string, Box>()
  const edges: { child: string; path: string }[] = []
  const kids = new Map<string, Area[]>()
  for (const a of p.areas) if (a.parent) kids.set(a.parent, [...(kids.get(a.parent) ?? []), a])
  const shown = (a: Area) => (open.has(a.id) ? (kids.get(a.id) ?? []) : [])
  const h = (a: Area) => heights.get(a.id) ?? estimate(a)
  const size = new Map<string, number>()
  const sizeOf = (a: Area): number => {
    const c = shown(a)
    const block = c.reduce((n, k) => n + sizeOf(k), 0) + GAP_Y * Math.max(0, c.length - 1)
    const s = Math.max(h(a), block)
    size.set(a.id, s)
    return s
  }
  const depthOf = (a: Area): number => 1 + Math.max(0, ...shown(a).map(depthOf))
  const port = (b: Box) => b.y + Math.min(b.h / 2, 24)
  const place = (a: Area, x: number, top: number) => {
    const s = size.get(a.id)!
    const box = { x, y: top + (s - h(a)) / 2, w: W, h: h(a) }
    boxes.set(a.id, box)
    const c = shown(a)
    const block = c.reduce((n, k) => n + size.get(k.id)!, 0) + GAP_Y * Math.max(0, c.length - 1)
    let y = top + (s - block) / 2
    for (const k of c) {
      place(k, x + W + GAP_X, y)
      const kb = boxes.get(k.id)!
      edges.push({ child: k.id, path: elbow(box.x + W, port(box), kb.x, port(kb), box.x + W + GAP_X / 2) })
      y += size.get(k.id)! + GAP_Y
    }
  }
  const root = rootOf(p)
  let bottom = 0
  let right = W
  if (root) {
    bottom = sizeOf(root)
    place(root, 0, 0)
    right = depthOf(root) * (W + GAP_X) - GAP_X
  }
  const shared = p.areas.filter((a) => a.kind === 'foundation' && !a.parent)
  let sharedBox: Box | undefined
  if (shared.length) {
    const top = bottom + SHARED_GAP
    let x = 0
    let tallest = 0
    for (const a of shared) {
      tallest = Math.max(tallest, sizeOf(a))
      place(a, x, top)
      x += depthOf(a) * (W + GAP_X)
    }
    sharedBox = { x: -20, y: top - 20, w: x - GAP_X + 40, h: tallest + 40 }
    bottom = top + tallest
    right = Math.max(right, x - GAP_X)
  }
  return { boxes, edges, bottom, right, sharedBox, kids }
}

// ─── Cards ──────────────────────────────────────────────────────────────────

const rootIcons = { house: House, server: Server, package: Package, boxes: Boxes, gamepad: Gamepad2 }
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
function childUnit(p: Project, parent: Area, count: number): string {
  if (parent.kind === 'root') {
    const kids = childrenOf(p, parent.id)
    if (kids.some((k) => k.kind === 'section')) return plural(count, p.vocab.section ?? 'section', p.vocab.sections ?? 'sections')
    return plural(count, p.vocab.group, p.vocab.groups)
  }
  if (parent.kind === 'section') return plural(count, p.vocab.group, p.vocab.groups)
  return plural(count, p.vocab.part, p.vocab.parts)
}
const MARK: Record<Item['kind'], string> = { note: '•', open: '?' }

function Card({
  p,
  a,
  box,
  here,
  open,
  count,
  onNavigate,
  onToggle,
  onChat,
  measure,
}: {
  p: Project
  a: Area
  box: Box
  here: boolean
  open: boolean
  count: number
  onNavigate: (id: string) => void
  onToggle: (id: string) => void
  onChat: (id: string) => void
  measure: (id: string, el: HTMLDivElement | null) => void
}) {
  const info = nodeInfo(p, open ? new Set([a.id]) : subtree(p, a.id))
  const items = a.items ?? []
  const plan = p.live?.planDir ? { project: p.id, nodeDir: a.id, areas: p.areas, onNavigate } : undefined
  const RootIcon = rootIcons[p.vocab.icon]
  return (
    <div
      ref={(el) => measure(a.id, el)}
      role="group"
      aria-label={a.name}
      data-node={a.id}
      className={`tnode tone-${info.tone}` + (here ? ' here' : '') + (a.kind === 'root' ? ' troot' : '')}
      style={{ left: box.x, top: box.y, width: W }}
      onClick={(e) => {
        if (!(e.target as Element).closest('button, a') && !window.getSelection()?.toString()) onNavigate(a.id)
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onChat(a.id)
      }}
    >
      <div className="thead">
        {a.kind === 'root' && <RootIcon size={15} className="ticon" />}
        <button className="ttitle" aria-label={a.name} title={a.name} onClick={() => onNavigate(a.id)}>
          {a.name}
        </button>
        {info.needs > 0 && (
          <button className="tasks" aria-label={`Answer question on ${a.name}`} onClick={() => onChat(a.id)}>
            {info.needs === 1 ? 'asks you' : `${info.needs} ask you`}
          </button>
        )}
        {!info.needs && !info.reading && info.ready > 0 && (
          <button className="tready" aria-label={'Review ' + a.name} title="Ready for review" onClick={() => onChat(a.id)}>
            Review
          </button>
        )}
        {count > 0 && (
          <button
            className={'ttoggle' + (open ? ' on' : '')}
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} ${childUnit(p, a, count)} of ${a.name}`}
            title={`${open ? 'Hide' : 'Show'} ${childUnit(p, a, count)}`}
            onClick={() => onToggle(a.id)}
          >
            {count}
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        )}
      </div>
      {items.length > 0 ? (
        <ul className="titems">
          {items.map((it, i) => (
            <li key={i} className={'ti-' + it.kind}>
              <i aria-hidden="true">{MARK[it.kind]}</i>
              <span>
                <NodeText text={it.text} root={p.live?.root} plan={plan} />
                {it.options?.length ? <em className="topts"> — {it.options.join(' / ')}</em> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="tempty">No notes yet</p>
      )}
    </div>
  )
}

// ─── Canvas ─────────────────────────────────────────────────────────────────

const openKey = (pid: string) => 'codeboard.open.' + pid
function loadOpen(p: Project): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(openKey(p.id)) || 'null')
    if (Array.isArray(saved)) return new Set(saved)
  } catch {
    /* a fresh set */
  }
  return new Set([rootOf(p)?.id ?? '.'])
}

export function Canvas({
  p,
  here,
  focusRequest,
  onNavigate,
  onAsk,
  onAccept,
}: {
  p: Project
  here?: string
  focusRequest: number
  onNavigate: (nodeId: string) => void
  onAsk: (text: string, at: AskAt) => void
  onAccept: (ids: string[]) => void
}) {
  const vp = useRef<HTMLDivElement>(null)
  const [cam, setCam] = useState<Cam>({ x: 40, y: 40, k: 1 })
  const [anim, setAnim] = useState(false)
  const [far, setFar] = useState(false)
  const [open, setOpen] = useState<Set<string>>(() => loadOpen(p))
  const [heights, setHeights] = useState<Map<string, number>>(new Map())
  const pan = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean }>(undefined)
  const els = useRef(new Map<string, HTMLDivElement>())
  const anchor = useRef<{ id: string; x: number; y: number }>(undefined)
  const pendingFocus = useRef<string | undefined>(undefined)
  const fitted = useRef(false)
  const [pop, setPop] = useState<{ node: string } | { x: number; y: number; under?: string }>()

  useEffect(() => {
    if (!pop) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPop(undefined)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pop])
  useEffect(() => setPop(undefined), [p.id])

  const root = rootOf(p)
  const cur = (here ? p.areas.find((a) => a.id === here) : undefined) ?? root
  const T = useMemo(() => layout(p, open, heights), [p, open, heights])

  useEffect(() => {
    try {
      localStorage.setItem(openKey(p.id), JSON.stringify([...open]))
    } catch {
      /* not remembered */
    }
  }, [p.id, open])

  useEffect(() => {
    if (!far && cam.k < FAR_IN) setFar(true)
    else if (far && cam.k > FAR_OUT) setFar(false)
  }, [cam.k, far])

  const viewport = () => ({ W: vp.current?.clientWidth ?? 900, H: vp.current?.clientHeight ?? 600 })
  function move(next: Cam, animate: boolean) {
    if (animate) {
      setAnim(true)
      setTimeout(() => setAnim(false), 300)
    } else setAnim(false)
    setCam(next)
  }
  function focusNode(id: string, animate = true) {
    const b = T.boxes.get(id)
    if (!b) return
    const { W: vw, H: vh } = viewport()
    const x = Math.max(24, Math.min((vw - b.w) / 2, vw * 0.3)) - b.x
    const top = 28
    const y = b.h + top + 40 < vh ? (vh - b.h) / 2 - b.y : top - b.y
    move({ k: 1, x, y }, animate)
  }
  function fit(animate = true) {
    const { W: vw, H: vh } = viewport()
    const pad = 40
    const k = Math.max(MIN_K, Math.min(1, vw / (T.right + pad * 2), (vh - 48) / (T.bottom + pad * 2)))
    move({ k, x: (vw - T.right * k) / 2, y: 24 + Math.max(0, (vh - 48 - T.bottom * k) / 2) }, animate)
  }

  const measure = (id: string, el: HTMLDivElement | null) => {
    if (el) els.current.set(id, el)
    else els.current.delete(id)
  }
  useLayoutEffect(() => {
    let changed = false
    const next = new Map(heights)
    for (const [id, el] of els.current) {
      const hh = el.offsetHeight
      if (hh && Math.abs((next.get(id) ?? -1) - hh) > 0.5) {
        next.set(id, hh)
        changed = true
      }
    }
    if (changed) setHeights(next)
  })

  const lastBoxes = useRef(T.boxes)
  useLayoutEffect(() => {
    const prev = lastBoxes.current
    lastBoxes.current = T.boxes
    if (pendingFocus.current && T.boxes.has(pendingFocus.current)) {
      const id = pendingFocus.current
      pendingFocus.current = undefined
      anchor.current = undefined
      focusNode(id)
      return
    }
    if (!fitted.current && root && T.boxes.has(root.id)) {
      fitted.current = true
      fit(false)
      return
    }
    const anchorId = anchor.current?.id ?? (cur && prev.has(cur.id) ? cur.id : undefined)
    if (!anchorId) return
    const was = anchor.current ?? prev.get(anchorId)
    const now = T.boxes.get(anchorId)
    anchor.current = undefined
    if (!was || !now || (was.x === now.x && was.y === now.y)) return
    setAnim(false)
    setCam((c) => ({ ...c, x: c.x - (now.x - was.x) * c.k, y: c.y - (now.y - was.y) * c.k }))
  }, [T])

  useLayoutEffect(() => {
    if (!focusRequest || !cur) return
    const above = pathTo(p, cur.id).slice(0, -1).map((a) => a.id)
    if (above.some((id) => !open.has(id))) {
      setOpen((o) => new Set([...o, ...above]))
      pendingFocus.current = cur.id
    } else focusNode(cur.id)
  }, [focusRequest])

  function toggle(id: string) {
    const b = T.boxes.get(id)
    if (b) anchor.current = { id, x: b.x, y: b.y }
    setOpen((o) => {
      const next = new Set(o)
      if (next.has(id)) for (const d of subtree(p, id)) next.delete(d)
      else next.add(id)
      return next
    })
  }

  const zoomAt = (c: Cam, sx: number, sy: number, f: number): Cam => {
    const k = Math.min(MAX_K, Math.max(MIN_K, c.k * f))
    const r = k / c.k
    return { k, x: sx - (sx - c.x) * r, y: sy - (sy - c.y) * r }
  }
  useEffect(() => {
    const el = vp.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      setAnim(false)
      const r = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) {
        const f = Math.exp(-e.deltaY * 0.01)
        setCam((c) => zoomAt(c, e.clientX - r.left, e.clientY - r.top, f))
      } else setCam((c) => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const zoomTo = (k: number) => {
    const { W: vw, H: vh } = viewport()
    const screen = (b: { x: number; y: number; w: number; h: number }) => ({
      x: cam.x + b.x * cam.k,
      y: cam.y + b.y * cam.k,
      w: b.w * cam.k,
      h: b.h * cam.k,
    })
    const visible = (s: ReturnType<typeof screen>) => s.x + s.w > 0 && s.x < vw && s.y + s.h > 0 && s.y < vh
    let pick = cur ? T.boxes.get(cur.id) : undefined
    if (!pick || !visible(screen(pick))) {
      let best = Infinity
      for (const b of T.boxes.values()) {
        const s = screen(b)
        const d = Math.hypot(s.x + s.w / 2 - vw / 2, s.y + s.h / 2 - vh / 2)
        if (d < best) (best = d), (pick = b)
      }
    }
    if (!pick) return move(zoomAt(cam, vw / 2, vh / 2, k / cam.k), true)
    const s = screen(pick)
    const px = Math.min(Math.max(s.x + s.w / 2, 0), vw)
    const py = Math.min(Math.max(s.y + Math.min(s.h / 2, 24 * cam.k), 0), vh)
    const next = zoomAt(cam, px, py, k / cam.k)
    const nx = next.x + pick.x * next.k
    const ny = next.y + pick.y * next.k
    const nw = pick.w * next.k
    const dx = nx < 24 ? 24 - nx : nx + nw > vw - 24 ? Math.max(24 - nx, vw - 24 - (nx + nw)) : 0
    const dy = ny < 24 ? 24 - ny : ny > vh - 80 ? vh - 80 - ny : 0
    move({ ...next, x: next.x + dx, y: next.y + dy }, true)
  }

  const outLinks = cur
    ? (cur.uses ?? []).map((id) => ({ a: p.areas.find((x) => x.id === id), soft: cur.soft?.includes(id) })).filter((x): x is { a: Area; soft: boolean | undefined } => !!x.a)
    : []
  const inLinks = cur && cur.kind !== 'root' ? usedBy(p, cur.id) : []
  const S = T.sharedBox
  const CHAT_W = 340

  function chatPlace(id: string): React.CSSProperties {
    const { W: vw, H: vh } = viewport()
    const b = T.boxes.get(id)
    if (!b) return pointPlace(vw / 2 - CHAT_W / 2, 40)
    const right = cam.x + (b.x + b.w) * cam.k + 12
    const left = cam.x + b.x * cam.k - 12 - CHAT_W
    const x = right + CHAT_W <= vw - 12 || left < 12 ? right : left
    return pointPlace(x, cam.y + b.y * cam.k, vh)
  }
  function pointPlace(x: number, y: number, vh = viewport().H): React.CSSProperties {
    const { W: vw } = viewport()
    const top = Math.round(Math.max(16, Math.min(y, Math.max(16, vh - 260))))
    return {
      left: Math.round(Math.max(12, Math.min(x, vw - CHAT_W - 12))),
      top,
      width: CHAT_W,
      maxHeight: Math.max(200, vh - top - 16),
    }
  }

  return (
    <div className="canvaswrap" role="region" aria-label="Canvas">
      <div
        ref={vp}
        className="cviewport"
        onPointerDown={(e) => {
          if (e.button !== 0) return
          if (pop) setPop(undefined)
          if ((e.target as HTMLElement).closest('.tnode')) return
          pan.current = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y, moved: false }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          const s = pan.current
          if (!s) return
          const dx = e.clientX - s.x
          const dy = e.clientY - s.y
          if (Math.abs(dx) + Math.abs(dy) > 3) s.moved = true
          if (s.moved) {
            setAnim(false)
            setCam((c) => ({ ...c, x: s.cx + dx, y: s.cy + dy }))
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          const r = e.currentTarget.getBoundingClientRect()
          setPop({ x: e.clientX - r.left, y: e.clientY - r.top })
        }}
        onPointerCancel={() => (pan.current = undefined)}
        onPointerUp={() => (pan.current = undefined)}
      >
        <div
          className={'cworld' + (anim ? ' anim' : '') + (far ? ' far' : '')}
          style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`, '--edge-unit': 1 / cam.k } as React.CSSProperties}
        >
          {S && (
            <div className="sharedband" role="group" aria-label={p.vocab.sharedTitle} style={{ left: S.x, top: S.y, width: S.w, height: S.h }}>
              <span className="sharedlabel">{p.vocab.sharedTitle}</span>
            </div>
          )}
          <svg className="cedges" width={1} height={1} aria-hidden="true">
            {T.edges.map(({ child, path }) => (
              <path key={child} d={path} className="e-tree" />
            ))}
          </svg>
          {p.areas.map((a) => {
            const b = T.boxes.get(a.id)
            if (!b) return null
            return (
              <Card
                key={a.id}
                p={p}
                a={a}
                box={b}
                here={a.id === cur?.id}
                open={open.has(a.id)}
                count={T.kids.get(a.id)?.length ?? 0}
                onNavigate={onNavigate}
                onToggle={toggle}
                onChat={(id) => setPop({ node: id })}
                measure={measure}
              />
            )
          })}
        </div>
      </div>

      {(outLinks.length > 0 || inLinks.length > 0) && (
        <div className="cedgechips" aria-label="Connected nodes">
          {outLinks.length > 0 && (
            <span className="chipgroup">
              <span className="chiplabel">
                <Link2 size={11} />
                {p.vocab.link === 'uses' ? 'Uses' : 'Links to'}
              </span>
              {outLinks.map(({ a, soft }) => (
                <button key={a.id} className={'edgechip' + (soft ? ' soft' : '')} onClick={() => onNavigate(a.id)} title={soft ? 'Optional link' : undefined}>
                  {a.name}
                  {soft && <em>optional</em>}
                </button>
              ))}
            </span>
          )}
          {inLinks.length > 0 && (
            <span className="chipgroup">
              <span className="chiplabel">
                <Link2 size={11} />
                Used by
              </span>
              {inLinks.slice(0, 6).map((a) => (
                <button key={a.id} className="edgechip" onClick={() => onNavigate(a.id)}>
                  {a.name}
                </button>
              ))}
              {inLinks.length > 6 && <span className="faint">+{inLinks.length - 6}</span>}
            </span>
          )}
        </div>
      )}

      <Activity
        p={p}
        onAccept={onAccept}
        onOpen={(node) => {
          onNavigate(node)
          setPop({ node })
        }}
      />
      {pop && 'node' in pop && (
        <NodeChat
          key={pop.node}
          p={p}
          id={pop.node}
          style={chatPlace(pop.node)}
          onAsk={onAsk}
          onAccept={onAccept}
          onNewHere={() => {
            const s = chatPlace(pop.node)
            setPop({ x: Number(s.left), y: Number(s.top), under: pop.node })
          }}
          onClose={() => setPop(undefined)}
        />
      )}
      {pop && 'x' in pop && (
        <NewNode
          key={pop.under ?? 'free'}
          p={p}
          under={pop.under}
          style={pointPlace(pop.x, pop.y)}
          onClose={() => setPop(undefined)}
          onCreate={(text, under) => {
            onAsk(text, { here: under, create: { under } })
            if (under) setOpen((o) => new Set([...o, ...pathTo(p, under).map((a) => a.id)]))
            setPop(undefined)
          }}
        />
      )}
      <div className="ccontrols" role="group" aria-label="Zoom">
        <button className="iconbtn" aria-label="Zoom out" onClick={() => zoomTo(cam.k / 1.25)}>
          <Minus size={14} />
        </button>
        <button className="zoomlabel mono" aria-label="Zoom to 100%" title="Zoom to 100%" onClick={() => zoomTo(1)}>
          {Math.round(cam.k * 100)}%
        </button>
        <button className="iconbtn" aria-label="Zoom in" onClick={() => zoomTo(cam.k * 1.25)}>
          <Plus size={14} />
        </button>
        <button className="iconbtn" aria-label="Fit the tree" title="Fit the tree" onClick={() => fit()}>
          <Scan size={14} />
        </button>
      </div>
    </div>
  )
}
