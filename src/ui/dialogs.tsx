// Popup menu and modal dialogs used by the shell (text, confirm, add project folder, exec approval).
import React, { useEffect, useRef, useState } from 'react'
import { FolderOpen, FolderPlus, ShieldAlert, Terminal, X } from 'lucide-react'
import { boardStore } from './bridge'

export type MenuItem = { label: string; danger?: boolean; onClick(): void }
export type MenuState = { x: number; y: number; items: MenuItem[] }
export type DialogState =
  | { kind: 'text'; title: string; label: string; value: string; submit: string; placeholder?: string; onSubmit(v: string): void }
  | { kind: 'confirm'; title: string; body: string; submit: string; danger?: boolean; onSubmit(): void }
  | { kind: 'add-project'; onSubmit(opts: { mode: 'open' | 'create'; folderPath: string; name?: string }): Promise<void> }
  | {
      kind: 'exec-approve'
      elementTitle: string
      command: string
      cwd: string
      manifestSummary?: {
        exec: string[]
        hosts: string[]
        secrets: string[]
      }
      contentHash?: string
      onApprove(always: boolean): void
      onDeny(): void
    }

export function Menu({ state, onClose }: { state: MenuState; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose()
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key)
    ref.current?.querySelector('button')?.focus()
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('keydown', key)
    }
  }, [onClose])
  const left = Math.min(state.x, window.innerWidth - 240)
  const top = Math.min(state.y, window.innerHeight - 40 - state.items.length * 32)
  return (
    <div ref={ref} className="menu" role="menu" style={{ left, top }}>
      {state.items.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          className={it.danger ? 'danger' : ''}
          onClick={() => {
            onClose()
            it.onClick()
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  )
}

export function Dialog({ state, onClose }: { state: DialogState; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [value, setValue] = useState(state.kind === 'text' ? state.value : '')

  // Add-project dialog state
  const [mode, setMode] = useState<'open' | 'create'>('open')
  const [folderPath, setFolderPath] = useState('')
  const [parentDir, setParentDir] = useState('')
  const [folderName, setFolderName] = useState('')
  const [projectName, setProjectName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  // Exec approval state
  const [alwaysAllow, setAlwaysAllow] = useState(false)

  useEffect(() => {
    ref.current?.showModal()
    if (state.kind === 'add-project' && boardStore.available()) {
      void boardStore.defaultParentDir().then((d) => setParentDir(d)).catch(() => {})
    }
  }, [state.kind])

  const handleClose = () => {
    if (state.kind === 'exec-approve') state.onDeny()
    onClose()
  }

  const computedCreatePath = (() => {
    const base = parentDir.trim().replace(/[\\/]+$/, '')
    const name = folderName.trim().replace(/^[/\\]+/, '')
    if (!base || !name) return ''
    return `${base}/${name}`
  })()

  const submit = async () => {
    if (state.kind === 'text') {
      state.onSubmit(value)
      onClose()
      return
    }
    if (state.kind === 'confirm') {
      state.onSubmit()
      onClose()
      return
    }
    if (state.kind === 'exec-approve') {
      state.onApprove(alwaysAllow)
      onClose()
      return
    }
    if (state.kind === 'add-project') {
      const target = mode === 'open' ? folderPath.trim() : computedCreatePath
      if (!target) {
        setErr(mode === 'open' ? 'Choose a folder to open.' : 'Enter a folder name and location.')
        return
      }
      setBusy(true)
      setErr('')
      try {
        await state.onSubmit({
          mode,
          folderPath: target,
          name: projectName.trim() || (mode === 'create' ? folderName.trim() : undefined),
        })
        onClose()
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
    }
  }

  const title =
    state.kind === 'add-project'
      ? 'Add project'
      : state.kind === 'exec-approve'
        ? 'Allow script execution?'
        : state.title

  const pickDir = async (forParent: boolean) => {
    const picked = await boardStore.pickCodebase().catch(() => null)
    if (!picked) return
    setErr('')
    if (forParent) {
      setParentDir(picked)
    } else {
      setFolderPath(picked)
      if (!projectName.trim()) {
        const base = picked.split(/[\\/]/).filter(Boolean).pop() || ''
        setProjectName(base)
      }
    }
  }

  return (
    <dialog
      ref={ref}
      className={`modal ${state.kind === 'add-project' || state.kind === 'exec-approve' ? 'medium-modal' : 'small-modal'}`}
      aria-label={title}
      onClose={handleClose}
      onCancel={handleClose}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="modalhead">
          <span>{title}</span>
          <button type="button" className="iconbtn" aria-label="Close" onClick={handleClose}>
            <X size={16} />
          </button>
        </div>

        <div className="dialog-body">
          {state.kind === 'text' && (
            <label>
              {state.label}
              <input autoFocus value={value} placeholder={state.placeholder} onChange={(e) => setValue(e.target.value)} />
            </label>
          )}

          {state.kind === 'confirm' && <p>{state.body}</p>}

          {state.kind === 'add-project' && (
            <>
              <div className="seg" role="tablist" aria-label="Project source">
                <button type="button" role="tab" aria-selected={mode === 'open'} onClick={() => { setMode('open'); setErr('') }}>
                  <FolderOpen size={14} /> Open folder
                </button>
                <button type="button" role="tab" aria-selected={mode === 'create'} onClick={() => { setMode('create'); setErr('') }}>
                  <FolderPlus size={14} /> Create folder
                </button>
              </div>
              <p className="dialog-hint">
                Board data, media, and agent HTML elements are stored inside <code>.codeboard/</code> in this project folder.
              </p>

              {mode === 'open' ? (
                <>
                  <label>
                    Project folder
                    <div className="path-row">
                      <input
                        autoFocus
                        aria-label="Project folder path"
                        placeholder="/path/to/your/repo"
                        value={folderPath}
                        onChange={(e) => {
                          setFolderPath(e.target.value)
                          setErr('')
                        }}
                      />
                      <button type="button" className="action secondary" onClick={() => void pickDir(false)}>
                        Browse…
                      </button>
                    </div>
                  </label>
                  <label>
                    Display name (optional)
                    <input
                      aria-label="Display name"
                      placeholder="Defaults to folder name"
                      value={projectName}
                      onChange={(e) => setProjectName(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label>
                    Folder name
                    <input
                      autoFocus
                      aria-label="New folder name"
                      placeholder="my-project"
                      value={folderName}
                      onChange={(e) => {
                        setFolderName(e.target.value)
                        setErr('')
                      }}
                    />
                  </label>
                  <label>
                    Location
                    <div className="path-row">
                      <input
                        aria-label="Parent folder"
                        placeholder="/Users/you/Projects"
                        value={parentDir}
                        onChange={(e) => {
                          setParentDir(e.target.value)
                          setErr('')
                        }}
                      />
                      <button type="button" className="action secondary" onClick={() => void pickDir(true)}>
                        Browse…
                      </button>
                    </div>
                  </label>
                  {computedCreatePath && (
                    <div className="path-preview">
                      Creates <code>{computedCreatePath}</code>
                    </div>
                  )}
                </>
              )}
              {err && (
                <p className="dialog-err" role="alert">
                  {err}
                </p>
              )}
            </>
          )}

          {state.kind === 'exec-approve' && (
            <>
              <div className="exec-warn">
                <ShieldAlert size={16} />
                <span>
                  <strong>{state.elementTitle}</strong> wants to run a command in your project folder.
                </span>
              </div>
              <div className="exec-cmd">
                <Terminal size={13} />
                <code>{state.command}</code>
              </div>
              <div className="path-preview">
                Working directory: <code>{state.cwd}</code>
              </div>
              {state.manifestSummary && (
                <div className="manifest-summary">
                  {state.manifestSummary.exec.length > 0 && (
                    <div>
                      <strong>Declared commands:</strong> <code>{state.manifestSummary.exec.join(', ')}</code>
                    </div>
                  )}
                  {state.manifestSummary.hosts.length > 0 && (
                    <div>
                      <strong>Allowed hosts:</strong> <code>{state.manifestSummary.hosts.join(', ')}</code>
                    </div>
                  )}
                  {state.manifestSummary.secrets.length > 0 && (
                    <div>
                      <strong>Host-bound secrets:</strong> <code>{state.manifestSummary.secrets.join(', ')}</code>
                    </div>
                  )}
                </div>
              )}
              <label className="check-row">
                <input type="checkbox" checked={alwaysAllow} onChange={(e) => setAlwaysAllow(e.target.checked)} />
                <span>
                  Always allow this exact version{state.contentHash ? ` (${state.contentHash.slice(0, 8)})` : ''} — re-prompts if edited
                </span>
              </label>
            </>
          )}
        </div>

        <div className="dialog-actions">
          <button type="button" className="action secondary" onClick={handleClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            className={`action${state.kind === 'confirm' && state.danger ? ' danger' : ''}`}
            disabled={busy || (state.kind === 'add-project' && !(mode === 'open' ? folderPath.trim() : computedCreatePath))}
          >
            {state.kind === 'add-project'
              ? mode === 'open'
                ? 'Open project'
                : 'Create project'
              : state.kind === 'exec-approve'
                ? 'Run command'
                : state.submit}
          </button>
        </div>
      </form>
    </dialog>
  )
}
