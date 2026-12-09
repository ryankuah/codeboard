// Device card: an iOS simulator (or Android emulator) streamed live through the main process's
// expo-device-hub proxy. Clicks and drags become touches, keys become keyboard input. The card stays
// mounted like browser and terminal cards, so hiding or moving it never restarts the stream.
// Layout follows T3 Code's DevicePanel / DeviceStreamView, reimplemented plainly.
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Camera, Home, Loader2, Power, RefreshCw, RotateCw, Settings, Smartphone, TriangleAlert } from 'lucide-react'
import { devicePropsOf } from '../../core/model'
import { deviceStreamUrl, devicesBridge } from '../bridge'
import type { DeviceEvent, DeviceHubStatus, DeviceInfo, DeviceRef, DeviceScreen, DeviceToolchain } from '../bridge'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps } from '../card-registry'

// ─── Shared device state (screen config and input status per device, hub status) ───

type LiveDevice = { screen?: DeviceScreen; inputConnected: boolean }
const live = new Map<string, LiveDevice>()
let hubStatus: DeviceHubStatus = { state: 'stopped', error: '' }
const listeners = new Set<() => void>()
let version = 0
const bump = () => {
  version++
  for (const fn of listeners) fn()
}
let subscribed = false
function ensureSubscribed() {
  if (subscribed || !devicesBridge.available()) return
  subscribed = true
  devicesBridge.onEvent((ev: DeviceEvent) => {
    if (ev.type === 'hub') hubStatus = ev.status
    else if (ev.type === 'screen') live.set(ev.deviceId, { inputConnected: false, ...live.get(ev.deviceId), screen: ev.screen })
    else if (ev.type === 'input') live.set(ev.deviceId, { ...live.get(ev.deviceId), inputConnected: ev.connected })
    bump()
  })
}
function useDeviceStore(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => version,
  )
}

// ─── Geometry: fit the (possibly rotated) stream into the card, map pointers back to it ───

const ROTATION: Record<string, number> = { landscape_left: 90, landscape_right: -90, portrait_upside_down: 180 }

type Fit = { cw: number; ch: number; ox: number; oy: number; rotate: number; swap: boolean }
function fitStream(box: { w: number; h: number }, raw: { w: number; h: number }, orientation: string | undefined): Fit | null {
  if (!box.w || !box.h || !raw.w || !raw.h) return null
  // serve-sim sends the raw (portrait) framebuffer; rotated devices are turned in CSS (input is remapped in main).
  const rotate = raw.w <= raw.h ? (ROTATION[orientation ?? ''] ?? 0) : 0
  const swap = Math.abs(rotate) === 90
  const dw = swap ? raw.h : raw.w
  const dh = swap ? raw.w : raw.h
  const scale = Math.min(box.w / dw, box.h / dh)
  const cw = dw * scale
  const ch = dh * scale
  return { cw, ch, ox: (box.w - cw) / 2, oy: (box.h - ch) / 2, rotate, swap }
}

// ─── Small pieces ───

function MissingTooling({ toolchain, onOpenSettings }: { toolchain: DeviceToolchain; onOpenSettings?: () => void }) {
  const rows: Array<{ label: string; fix: string }> = []
  if (!toolchain.ios.available) rows.push({ label: `iOS: ${toolchain.ios.detail}`, fix: toolchain.ios.fix })
  if (!toolchain.android.available) {
    if (!toolchain.android.sdkPath) rows.push({ label: 'Android: SDK not found', fix: toolchain.android.adb.fix })
    else {
      if (!toolchain.android.adb.found) rows.push({ label: 'Android: adb not found', fix: toolchain.android.adb.fix })
      if (!toolchain.android.emulator.found) rows.push({ label: 'Android: emulator not found', fix: toolchain.android.emulator.fix })
    }
  }
  if (!toolchain.tools.hub.installed) rows.push({ label: 'expo-device-hub is not installed', fix: 'Run npm install in the Codeboard folder.' })
  return (
    <div className="device-empty" role="status">
      <TriangleAlert size={20} className="device-empty-icon warn" />
      <strong>Device tooling is missing</strong>
      <ul className="device-missing">
        {rows.map((r) => (
          <li key={r.label}>
            <span>{r.label}</span>
            {r.fix && <small>{r.fix}</small>}
          </li>
        ))}
      </ul>
      {onOpenSettings && (
        <button type="button" className="action secondary" onClick={onOpenSettings}>
          <Settings size={13} /> Open Settings → Devices
        </button>
      )}
    </div>
  )
}

function DevicePicker({
  devices,
  warnings,
  loading,
  error,
  onPick,
  onRefresh,
}: {
  devices: DeviceInfo[]
  warnings: string[]
  loading: boolean
  error: string
  onPick(d: DeviceInfo): void
  onRefresh(): void
}) {
  const groups = useMemo(() => {
    const ios = devices.filter((d) => d.platform === 'ios' && d.supported)
    const android = devices.filter((d) => d.platform === 'android')
    const sort = (list: DeviceInfo[]) => [...list].sort((a, b) => Number(b.booted) - Number(a.booted) || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name))
    return [
      { label: 'iOS simulators', items: sort(ios) },
      { label: 'Android emulators', items: sort(android) },
    ].filter((g) => g.items.length)
  }, [devices])
  return (
    <div className="device-picker">
      <div className="device-picker-head">
        <strong>Choose a device</strong>
        <button type="button" className="iconbtn" aria-label="Refresh devices" title="Refresh" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
        </button>
      </div>
      {error && <p className="device-error" role="alert">{error}</p>}
      {loading && !devices.length && (
        <p className="device-dim">
          <Loader2 size={13} className="spin" /> Starting the device hub…
        </p>
      )}
      {!loading && !devices.length && !error && <p className="device-dim">No simulators found.</p>}
      <div className="device-list" role="listbox" aria-label="Devices">
        {groups.map((g) => (
          <div key={g.label} className="device-group">
            <span className="device-group-label">{g.label}</span>
            {g.items.map((d) => (
              <button key={d.id} type="button" role="option" aria-selected={false} className="device-row" onClick={() => onPick(d)}>
                <Smartphone size={14} />
                <span className="device-row-name">{d.name}</span>
                <span className="device-row-ver">{d.version}</span>
                {d.booted && <span className="device-row-booted" title="Booted" />}
              </button>
            ))}
          </div>
        ))}
      </div>
      {warnings.length > 0 && <p className="device-dim small">{warnings[0]}</p>}
    </div>
  )
}

// ─── Live stream ───

function DeviceStream({ device, onError }: { device: DeviceRef; onError(msg: string): void }) {
  useDeviceStore()
  const state = live.get(device.id)
  const boxRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [natural, setNatural] = useState({ w: 0, h: 0 })
  const [gen, setGen] = useState(0)
  const pressed = useRef(false)
  const lastPoint = useRef<{ x: number; y: number } | null>(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setBox({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])

  // Multipart images may not fire `load` until the response ends, so poll for the first frame.
  useEffect(() => {
    setNatural({ w: 0, h: 0 })
    const t = window.setInterval(() => {
      const img = imgRef.current
      if (img && img.naturalWidth > 0) {
        onErrorRef.current('')
        setNatural((n) => (n.w === img.naturalWidth && n.h === img.naturalHeight ? n : { w: img.naturalWidth, h: img.naturalHeight }))
      }
    }, 250)
    return () => window.clearInterval(t)
  }, [gen, device.id])

  useEffect(() => {
    void devicesBridge.connectInput({ id: device.id, platform: device.platform }).catch(() => {})
    return () => {
      void devicesBridge.disconnectInput(device.id).catch(() => {})
    }
  }, [device.id, device.platform])

  const raw = natural.w ? natural : state?.screen?.width ? { w: state.screen.width, h: state.screen.height } : { w: 0, h: 0 }
  const fit = fitStream(box, raw, state?.screen?.orientation)

  const toPoint = (e: React.PointerEvent) => {
    const el = boxRef.current
    if (!el || !fit) return null
    const r = el.getBoundingClientRect()
    const x = (e.clientX - r.left - fit.ox) / fit.cw
    const y = (e.clientY - r.top - fit.oy) / fit.ch
    if (x < 0 || y < 0 || x > 1 || y > 1) return null
    return { x, y }
  }
  const send = (phase: 'begin' | 'move' | 'end', p: { x: number; y: number }) =>
    void devicesBridge.input({ deviceId: device.id, kind: 'touch', phase, x: p.x, y: p.y })

  const imgStyle: React.CSSProperties = fit
    ? fit.swap
      ? { width: fit.ch, height: fit.cw, left: fit.ox + (fit.cw - fit.ch) / 2, top: fit.oy + (fit.ch - fit.cw) / 2, transform: `rotate(${fit.rotate}deg)` }
      : { width: fit.cw, height: fit.ch, left: fit.ox, top: fit.oy, transform: fit.rotate ? `rotate(${fit.rotate}deg)` : undefined }
    : { width: '100%', height: '100%', left: 0, top: 0, objectFit: 'contain' }

  const streaming = natural.w > 0
  return (
    <div
      ref={boxRef}
      className="device-stream nodrag nowheel"
      tabIndex={0}
      role="application"
      aria-label={`${device.name || 'Device'} screen`}
      data-streaming={streaming ? 'true' : 'false'}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        if (e.target instanceof Element && e.target.closest('button')) return
        e.stopPropagation()
        e.currentTarget.focus()
        const p = toPoint(e)
        if (!p) return
        pressed.current = true
        lastPoint.current = p
        e.currentTarget.setPointerCapture(e.pointerId)
        send('begin', p)
      }}
      onPointerMove={(e) => {
        if (!pressed.current) return
        const p = toPoint(e)
        if (p) {
          lastPoint.current = p
          send('move', p)
        }
      }}
      onPointerUp={(e) => {
        if (!pressed.current) return
        pressed.current = false
        const el = boxRef.current
        const r = el?.getBoundingClientRect()
        const p = toPoint(e) ?? (r && fit ? { x: Math.min(1, Math.max(0, (e.clientX - r.left - fit.ox) / fit.cw)), y: Math.min(1, Math.max(0, (e.clientY - r.top - fit.oy) / fit.ch)) } : null)
        lastPoint.current = null
        if (p) send('end', p)
      }}
      onPointerCancel={() => {
        if (!pressed.current) return
        pressed.current = false
        if (lastPoint.current) {
          send('end', lastPoint.current)
          lastPoint.current = null
        }
      }}
      onKeyDown={(e) => {
        if (e.metaKey) return
        e.preventDefault()
        e.stopPropagation()
        void devicesBridge.input({ deviceId: device.id, kind: 'key', phase: 'down', code: e.code })
      }}
      onKeyUp={(e) => {
        if (e.metaKey) return
        e.preventDefault()
        e.stopPropagation()
        void devicesBridge.input({ deviceId: device.id, kind: 'key', phase: 'up', code: e.code })
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <img
        key={gen}
        ref={imgRef}
        className="device-frame"
        src={deviceStreamUrl(device)}
        alt=""
        draggable={false}
        style={imgStyle}
        onError={() => {
          onError('The device stream stopped.')
        }}
      />
      {!streaming && (
        <div className="device-overlay">
          <Loader2 size={16} className="spin" /> Connecting to {device.name || 'device'}…
        </div>
      )}
      {streaming && state && !state.inputConnected && <span className="device-input-badge">View only · input connecting…</span>}
      <button
        type="button"
        className="device-reconnect iconbtn"
        aria-label="Reconnect stream"
        title="Reconnect"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => {
          onError('')
          setGen((g) => g + 1)
        }}
      >
        <RefreshCw size={12} />
      </button>
    </div>
  )
}

// ─── Card body ───

type Phase = 'checking' | 'missing' | 'pick' | 'booting' | 'live' | 'error' | 'unsupported'

function DeviceCardBody({ card, actions }: CardBodyProps) {
  useDeviceStore()
  const props = devicePropsOf(card)
  const device = useMemo<DeviceRef | null>(
    () => (props.deviceId && props.platform ? { id: props.deviceId, platform: props.platform, name: props.deviceName } : null),
    [props.deviceId, props.platform, props.deviceName],
  )
  const [phase, setPhase] = useState<Phase>('checking')
  const [checked, setChecked] = useState(false)
  const [toolchain, setToolchain] = useState<DeviceToolchain | null>(null)
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [listing, setListing] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [retry, setRetry] = useState(0)
  const startedFor = useRef<string>('')
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    ensureSubscribed()
    return () => {
      mounted.current = false
    }
  }, [])

  const refreshList = useCallback(async () => {
    setListing(true)
    setError('')
    try {
      const r = await devicesBridge.list()
      if (!mounted.current) return []
      setDevices(r.devices)
      setWarnings(r.warnings)
      setToolchain(r.toolchain)
      return r.devices
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
      return []
    } finally {
      if (mounted.current) setListing(false)
    }
  }, [])

  const choose = useCallback(
    (d: DeviceInfo) => {
      actions.updateCardProps(card.id, { deviceId: d.id, platform: d.platform, deviceName: d.name, osVersion: d.version })
      if (card.title === 'Device' || !card.title.trim()) actions.renameCard(card.id, d.name)
    },
    [actions, card.id, card.title],
  )

  // Check tooling once; then list devices (starts the hub) when no device is chosen yet.
  useEffect(() => {
    if (!devicesBridge.available()) {
      setPhase('error')
      setError('Devices are only available in the desktop app.')
      return
    }
    let cancelled = false
    void devicesBridge.status().then(async (st) => {
      if (cancelled) return
      setToolchain(st.toolchain)
      setChecked(true)
      if (!st.toolchain.ios.available && !st.toolchain.android.available) return setPhase('missing')
      if (!st.toolchain.tools.hub.installed) return setPhase('missing')
      if (!device) {
        setPhase('pick')
        const list = await refreshList()
        if (cancelled) return
        const def = st.settings.defaultDeviceId && list.find((d) => d.id === st.settings.defaultDeviceId)
        if (def) choose(def)
      }
    }, (e) => {
      if (!cancelled) {
        setPhase('error')
        setError(e instanceof Error ? e.message : String(e))
      }
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // With a device chosen: boot it if needed, attach its stream, then go live.
  useEffect(() => {
    if (!device || !devicesBridge.available() || !checked) return
    if (phase === 'missing') return
    const key = `${device.id}:${device.platform}`
    if (startedFor.current === key) return
    startedFor.current = key
    if (device.platform === 'android') {
      setPhase('unsupported')
      return
    }
    let cancelled = false
    setError('')
    setPhase('booting')
    void (async () => {
      try {
        const list = await refreshList()
        if (cancelled) return
        const info = list.find((d) => d.id === device.id)
        if (!info) throw new Error(`${device.name || 'This device'} is no longer installed.`)
        if (!info.booted) {
          setBusy('Booting…')
          await devicesBridge.boot(device)
        } else {
          setBusy('Attaching…')
          await devicesBridge.attach(device)
        }
        if (!cancelled) setPhase('live')
      } catch (e) {
        if (!cancelled) {
          setPhase('error')
          setError(e instanceof Error ? e.message : String(e))
        }
      } finally {
        if (!cancelled) setBusy('')
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device?.id, device?.platform, checked, phase === 'missing', retry])

  // A restarted hub needs the stream attached again: re-run boot/attach for a live card.
  const hubStartedAt = hubStatus.state === 'running' ? hubStatus.startedAt ?? 0 : 0
  const lastHubStart = useRef(hubStartedAt)
  useEffect(() => {
    if (!hubStartedAt || hubStartedAt === lastHubStart.current) return
    const previous = lastHubStart.current
    lastHubStart.current = hubStartedAt
    if (previous && device && phase === 'live') {
      startedFor.current = ''
      setRetry((r) => r + 1)
    }
  }, [hubStartedAt, device, phase])

  const changeDevice = () => {
    startedFor.current = ''
    actions.updateCardProps(card.id, { deviceId: undefined, platform: undefined, deviceName: undefined, osVersion: undefined })
    setPhase('pick')
    void refreshList()
  }

  const screenshot = async () => {
    if (!device) return
    setBusy('Capturing…')
    try {
      const { dataUrl } = await devicesBridge.screenshot(device)
      if (mounted.current) actions.addImageCard?.(card.id, dataUrl, `${device.name || 'Device'} screenshot`)
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const openSettings = actions.openSettings ? () => actions.openSettings?.('devices') : undefined

  return (
    <div className="device-card">
      {device && (
        <div className="device-toolbar">
          <span className="device-name" title={`${device.name ?? ''} ${props.osVersion ?? ''}`}>
            {/* The card header already shows the device name; show the OS and platform here. */}
            <small>{props.osVersion || (device.platform === 'ios' ? 'iOS' : 'Android')}</small>
            {card.title !== device.name && <span>{device.name}</span>}
          </span>
          <span className="device-toolbar-actions">
            {busy && (
              <span className="device-busy">
                <Loader2 size={12} className="spin" /> {busy}
              </span>
            )}
            <button type="button" className="iconbtn" aria-label="Home" title="Home (double-click: app switcher)" disabled={phase !== 'live'}
              onClick={() => void devicesBridge.input({ deviceId: device.id, kind: 'button', button: 'home' })}
              onDoubleClick={() => void devicesBridge.input({ deviceId: device.id, kind: 'button', button: 'appSwitcher' })}>
              <Home size={13} />
            </button>
            <button type="button" className="iconbtn" aria-label="Rotate" title="Rotate" disabled={phase !== 'live'} onClick={() => void devicesBridge.input({ deviceId: device.id, kind: 'rotate' })}>
              <RotateCw size={13} />
            </button>
            <button type="button" className="iconbtn" aria-label="Screenshot" title="Screenshot (adds an image subcard)" disabled={phase !== 'live'} onClick={() => void screenshot()}>
              <Camera size={13} />
            </button>
            <button type="button" className="iconbtn" aria-label="Change device" title="Change device" onClick={changeDevice}>
              <RefreshCw size={13} />
            </button>
            <button type="button" className="iconbtn" aria-label="Shut down device" title="Shut down"
              onClick={() => {
                const target = device
                startedFor.current = ''
                setPhase('pick')
                actions.updateCardProps(card.id, { deviceId: undefined, platform: undefined, deviceName: undefined, osVersion: undefined })
                void devicesBridge
                  .shutdown(target)
                  .then(() => mounted.current && void refreshList())
                  .catch((e) => mounted.current && setError(e instanceof Error ? e.message : String(e)))
              }}>
              <Power size={13} />
            </button>
          </span>
        </div>
      )}
      <div className="device-body">
        {phase === 'checking' && (
          <div className="device-empty">
            <Loader2 size={16} className="spin" /> Checking device tools…
          </div>
        )}
        {phase === 'missing' && toolchain && <MissingTooling toolchain={toolchain} onOpenSettings={openSettings} />}
        {(phase === 'pick' || (!device && phase !== 'missing' && phase !== 'checking' && phase !== 'error')) && (
          <DevicePicker devices={devices} warnings={warnings} loading={listing} error={error || (hubStatus.state === 'error' ? hubStatus.error : '')} onPick={choose} onRefresh={() => void refreshList()} />
        )}
        {device && phase === 'booting' && (
          <div className="device-empty">
            <Loader2 size={16} className="spin" /> {busy || 'Preparing'} {device.name}
          </div>
        )}
        {device && phase === 'live' && <DeviceStream device={device} onError={(m) => setError(m)} />}
        {device && phase === 'unsupported' && (
          <div className="device-empty">
            <TriangleAlert size={18} className="device-empty-icon warn" />
            <strong>Android streaming isn't supported yet</strong>
            <span className="device-dim">Agents can still drive this emulator through agent-device.</span>
          </div>
        )}
        {phase === 'error' && (
          <div className="device-empty" role="alert">
            <TriangleAlert size={18} className="device-empty-icon warn" />
            <strong>Device unavailable</strong>
            <span className="device-dim">{error}</span>
            <span className="device-empty-actions">
              {device && (
                <button type="button" className="action secondary" onClick={() => { startedFor.current = ''; setRetry((r) => r + 1) }}>
                  Retry
                </button>
              )}
              {openSettings && (
                <button type="button" className="action secondary" onClick={openSettings}>
                  <Settings size={13} /> Settings → Devices
                </button>
              )}
            </span>
          </div>
        )}
        {phase === 'live' && error && <p className="device-error floating" role="alert">{error}</p>}
      </div>
    </div>
  )
}

registerCardUI({
  kind: 'device',
  addMenu: { label: 'Device', hint: 'iOS simulator or Android emulator', order: 30, keywords: 'simulator emulator ios android phone' },
  iconClass: 'device',
  icon: (size = 13) => <Smartphone size={size} className="item-icon device" />,
  Body: DeviceCardBody,
})
