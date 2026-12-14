import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import { boardStore, type InstalledSkill } from './bridge'

const commands = [
  ['skill', 'Choose an installed skill'],
  ['attach', 'Reference a board card'],
  ['fork', 'Fork from the latest reply'],
  ['history', 'Show or hide work history'],
  ['new', 'Start a thread beside this card'],
  ['stop', 'Stop the current turn'],
  ['clear', 'Clear messages and start a fresh session'],
] as const
type Command = typeof commands[number][0]
type Option = { label: string; detail: string; choose(): void }

export function useSlashCommands(
  box: RefObject<HTMLDivElement | null>, projectId: string, provider: string, active: boolean,
  available: { stop: boolean; fork: boolean }, text: string, replace: (text: string) => void, run: (command: Command) => void,
) {
  const [skills, setSkills] = useState<InstalledSkill[]>()
  const [dismissed, dismiss] = useState(false)
  const [index, select] = useState(0)
  const slash = active && text.startsWith('/')
  useEffect(() => {
    setSkills(undefined)
    if (!slash) return
    let alive = true
    void boardStore.listSkills(projectId, provider).then(
      result => { if (alive) setSkills(result) },
      () => { if (alive) setSkills([]) },
    )
    return () => { alive = false }
  }, [projectId, provider, slash])
  useLayoutEffect(() => { dismiss(false); select(0) }, [text, active])

  const name = text.slice(1).split(/\s/)[0]
  const explicit = /^\/skill\s/.test(text)
  const arg = explicit ? text.slice(7).trimStart() : text.slice(1)
  const match = skills?.find(s => s.name === arg.split(/\s/)[0])
  const query = arg.toLowerCase()
  const options: Option[] = []
  const enabled = (key: Command) => key === 'stop' || key === 'fork' ? available[key] : true
  const choose = (key: Command) => {
    if (!enabled(key)) return
    if (key === 'skill') replace('/skill ')
    else run(key)
  }
  if (slash && !dismissed && !/\s/.test(arg)) {
    if (!explicit) {
      for (const [key, detail] of commands) {
        if (enabled(key) && key.startsWith(query)) options.push({ label: '/' + key, detail, choose: () => choose(key) })
      }
    }
    for (const skill of skills ?? []) {
      if (!skill.name.toLowerCase().includes(query)) continue
      options.push({
        label: '/' + skill.name, detail: skill.description || 'Installed skill',
        choose: () => replace('/skill ' + skill.name + ' '),
      })
    }
  }
  const current = Math.min(index, Math.max(0, options.length - 1))
  const empty = explicit && !match ? (skills ? 'No matching skills' : 'Loading skills…')
    : text === '/stop' && !available.stop ? 'No turn is running'
    : text === '/fork' && !available.fork ? 'No completed reply to fork' : ''
  const open = slash && !dismissed && Boolean(options.length || empty)
  const menu = open ? <CommandMenu box={box} options={options} current={current} empty={empty} /> : null

  function key(e: KeyboardEvent) {
    if (!open || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false
    if (e.key === 'Enter' && match && current === 0 && !commands.some(([key]) => '/' + key === text)) return false
    if (e.key === 'Escape') dismiss(true)
    else if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      select((current + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
    } else if (options.length && (e.key === 'Tab' || e.key === 'Enter')) options[current].choose()
    else return false
    return true
  }

  async function submit(): Promise<{ handled: boolean; path?: string }> {
    if (!text.startsWith('/')) return { handled: false }
    if (text.trim() === '/help') {
      replace('/')
      return { handled: true }
    }
    const builtIn = commands.find(([key]) => text.trim() === '/' + key)
    if (builtIn) {
      choose(builtIn[0])
      return { handled: true }
    }
    if (text === '/') return { handled: true }
    // Enter can beat the first IPC response after pasting a complete invocation.
    const skill = match ?? (skills === undefined && /^[\w.-]+$/.test(name)
      ? (await boardStore.listSkills(projectId, provider).catch(() => [])).find(s => s.name === arg.split(/\s/)[0])
      : undefined)
    if (explicit && !skill) {
      dismiss(false)
      return { handled: true }
    }
    return { handled: false, path: skill?.path }
  }
  return { menu, key, submit }
}

// Anchor to the scaled composer, outside scroll and widget clipping boundaries.
function CommandMenu({ box, options, current, empty }: {
  box: RefObject<HTMLDivElement | null>; options: Option[]; current: number; empty: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    let frame = 0
    function place() {
      const rect = box.current?.getBoundingClientRect()
      const el = ref.current
      if (!rect || !el) return
      const width = Math.min(innerWidth - 16, Math.min(520, Math.max(rect.width, 280)))
      el.style.width = width + 'px'
      el.style.left = Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px'
      const above = rect.top - el.offsetHeight - 14
      el.style.top = Math.max(8, above >= 8 ? above : Math.min(innerHeight - el.offsetHeight - 8, rect.bottom + 8)) + 'px'
      frame = requestAnimationFrame(place)
    }
    place()
    return () => cancelAnimationFrame(frame)
  }, [box])
  useLayoutEffect(() => {
    ref.current?.children[current]?.scrollIntoView({ block: 'nearest' })
  }, [current])
  return createPortal(
    <div ref={ref} className="command-menu nowheel" role="listbox" aria-label="Chat commands"
      onPointerDown={e => { e.preventDefault(); e.stopPropagation() }}>
      {!options.length && <div>{empty}</div>}
      {options.map((option, i) => (
        <button key={i} type="button" role="option" aria-selected={i === current}
          onClick={option.choose} title={option.detail}>
          <strong>{option.label}</strong><span>{option.detail}</span>
        </button>
      ))}
    </div>, document.body,
  )
}
