// Settings → Devices: toolchain status with fix hints, pinned tool versions, hub status with Restart,
// whether agents may drive devices, and an optional default device. Layout follows T3 Code's
// DeviceSourcesSettings / DeviceToolVersions, rebuilt with Codeboard's settings styles.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Loader2, RefreshCw, TriangleAlert, X } from 'lucide-react'
import { devicesBridge } from './bridge'
import type { DeviceHubStatus, DeviceInfo, DeviceSettings, DeviceToolchain } from './bridge'

function StatusDot({ ok, warn }: { ok: boolean; warn?: boolean }) {
  return <i className={`dot ${ok ? 'green' : warn ? 'amber' : 'red'}`} />
}

function CheckRow({ label, ok, detail, fix }: { label: string; ok: boolean; detail?: string; fix?: string }) {
  return (
    <div className="prov-row device-check">
      <span className="prov-row-label">{label}</span>
      <span className="prov-row-val device-check-val">
        <span className="device-check-line">
          {ok ? <Check size={13} className="ok-icon" /> : <X size={13} className="bad-icon" />}
          <span>{detail || (ok ? 'Found' : 'Not found')}</span>
        </span>
        {!ok && fix && <small className="device-fix">{fix}</small>}
      </span>
    </div>
  )
}

export function DeviceSettingsPanel() {
  const [toolchain, setToolchain] = useState<DeviceToolchain | null>(null)
  const [hub, setHub] = useState<DeviceHubStatus>({ state: 'stopped', error: '' })
  const [settings, setSettings] = useState<DeviceSettings | null>(null)
  const [sdkDraft, setSdkDraft] = useState('')
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!devicesBridge.available()) return
    setLoading(true)
    setError('')
    try {
      const st = await devicesBridge.status()
      if (!mounted.current) return
      setToolchain(st.toolchain)
      setHub(st.hub)
      setSettings(st.settings)
      setSdkDraft(st.settings.androidSdkPath)
      // Listing devices starts the hub, so only list once something can run.
      if ((st.toolchain.ios.available || st.toolchain.android.available) && st.hub.state === 'running') {
        const r = await devicesBridge.list()
        if (!mounted.current) return
        setDevices(r.devices)
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    return devicesBridge.onEvent((ev) => {
      if (!mounted.current || ev.type !== 'hub') return
      setHub(ev.status)
      if (ev.status.state === 'running') {
        void devicesBridge
          .list()
          .then((r) => mounted.current && setDevices(r.devices))
          .catch(() => {})
      }
    })
  }, [refresh])

  const save = async (patch: Partial<DeviceSettings>) => {
    try {
      const next = await devicesBridge.setSettings(patch)
      if (!mounted.current) return
      setSettings(next)
      if ('androidSdkPath' in patch) {
        const st = await devicesBridge.status()
        if (mounted.current) setToolchain(st.toolchain)
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
    }
  }

  const restart = async () => {
    setRestarting(true)
    setError('')
    try {
      await devicesBridge.restartHub()
      const r = await devicesBridge.list()
      if (mounted.current) setDevices(r.devices)
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mounted.current) setRestarting(false)
    }
  }

  if (!devicesBridge.available()) return <p className="connection-hint">Devices are only available in the desktop app.</p>
  if (!toolchain || !settings) {
    if (error) {
      return (
        <div className="device-settings" aria-label="Device settings">
          <p className="connerr" role="alert">{error}</p>
          <button type="button" className="action secondary device-refresh" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={12} className={loading ? 'spin' : ''} /> Recheck tools
          </button>
        </div>
      )
    }
    return (
      <p className="connection-progress" role="status">
        <Loader2 size={13} className="spin" /> Checking device tools…
      </p>
    )
  }

  const a = toolchain.android
  const hubLabel = hub.state === 'running' ? 'Running' : hub.state === 'starting' ? 'Starting…' : hub.state === 'error' ? 'Error' : 'Stopped'
  const pinned = (t: { version?: string; pinned?: string; installed: boolean }) =>
    !t.installed ? 'Not installed' : t.pinned && t.version !== t.pinned ? `v${t.version} (pinned ${t.pinned})` : `v${t.version}`

  return (
    <div className="device-settings" aria-label="Device settings">
      <div className="prov-section">
        <div className="prov-section-head">
          <h3>iOS</h3>
          <StatusDot ok={toolchain.ios.available} />
        </div>
        <CheckRow label="Xcode & simctl" ok={toolchain.ios.available} detail={toolchain.ios.detail} fix={toolchain.ios.fix} />
      </div>

      <div className="prov-section">
        <div className="prov-section-head">
          <h3>Android</h3>
          <StatusDot ok={a.available} warn={!a.available} />
        </div>
        <div className="prov-row">
          <label className="prov-row-label" htmlFor="android-sdk">SDK path</label>
          <span className="prov-row-val device-sdk">
            <input
              id="android-sdk"
              className="mono"
              value={sdkDraft}
              placeholder={a.sdkPath || a.candidates[a.candidates.length - 2] || '~/Library/Android/sdk'}
              onChange={(e) => setSdkDraft(e.target.value)}
              onBlur={() => sdkDraft !== settings.androidSdkPath && void save({ androidSdkPath: sdkDraft })}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
            <small className="device-fix">
              {a.sdkPath ? `Using ${a.sdkPath} (${a.sdkSource})` : 'Not found. Leave empty to auto-detect from ANDROID_HOME or ~/Library/Android/sdk.'}
            </small>
          </span>
        </div>
        <CheckRow label="adb" ok={a.adb.found} detail={a.adb.found ? a.adb.path : undefined} fix={a.adb.fix} />
        <CheckRow label="emulator" ok={a.emulator.found} detail={a.emulator.found ? a.emulator.path : undefined} fix={a.emulator.fix} />
        {a.sdkPath && (
          <CheckRow label="avdmanager" ok={a.avdmanager.found} detail={a.avdmanager.found ? a.avdmanager.path : 'Not found (optional)'} fix={a.avdmanager.fix} />
        )}
        {a.available && <small className="device-fix">Android emulators can be booted and driven by agents; live streaming in the card is iOS-only for now.</small>}
      </div>

      <div className="prov-section">
        <div className="prov-section-head">
          <h3>Device hub</h3>
          <StatusDot ok={hub.state === 'running'} warn={hub.state !== 'error'} />
        </div>
        <div className="prov-row">
          <span className="prov-row-label">Status</span>
          <span className="prov-row-val">
            <span>{hubLabel}</span>
            <button type="button" className="action secondary device-restart" onClick={() => void restart()} disabled={restarting}>
              <RefreshCw size={12} className={restarting ? 'spin' : ''} /> {hub.state === 'running' ? 'Restart' : 'Start'}
            </button>
          </span>
        </div>
        {hub.error && (
          <div className="prov-row">
            <span className="prov-row-label">Last error</span>
            <span className="prov-row-val device-hub-error">
              <TriangleAlert size={13} /> {hub.error}
            </span>
          </div>
        )}
        <div className="prov-row">
          <span className="prov-row-label">expo-device-hub</span>
          <span className="prov-row-val mono">{pinned(toolchain.tools.hub)}</span>
        </div>
        <div className="prov-row">
          <span className="prov-row-label">agent-device</span>
          <span className="prov-row-val mono">{pinned(toolchain.tools.agentDevice)}</span>
        </div>
      </div>

      <div className="prov-section">
        <div className="prov-section-head">
          <h3>Agents</h3>
        </div>
        <div className="prov-row">
          <span className="prov-row-label">Let agents drive devices</span>
          <span className="prov-row-val">
            <button
              type="button"
              role="switch"
              aria-checked={settings.agentsCanDrive}
              aria-label="Let agents drive devices"
              className={`prov-switch${settings.agentsCanDrive ? ' on' : ''}`}
              onClick={() => void save({ agentsCanDrive: !settings.agentsCanDrive })}
            >
              <span className="prov-switch-thumb" />
            </button>
            <small className="device-fix">When a device card is dragged into a thread, its agent gets agent-device's tools for that device.</small>
          </span>
        </div>
        <div className="prov-row">
          <label className="prov-row-label" htmlFor="default-device">Default device</label>
          <span className="prov-row-val">
            <select id="default-device" value={settings.defaultDeviceId} onChange={(e) => void save({ defaultDeviceId: e.target.value })}>
              <option value="">Ask each time</option>
              {devices
                .filter((d) => d.supported)
                .map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} · {d.version}
                  </option>
                ))}
              {settings.defaultDeviceId && !devices.some((d) => d.supported && d.id === settings.defaultDeviceId) && (
                <option value={settings.defaultDeviceId}>{settings.defaultDeviceId}</option>
              )}
            </select>
            {!devices.length && <small className="device-fix">{hub.state === 'running' ? 'Loading devices…' : 'Start the hub to list devices.'}</small>}
          </span>
        </div>
      </div>

      {error && <p className="connerr" role="alert">{error}</p>}
      <button type="button" className="action secondary device-refresh" onClick={() => void refresh()} disabled={loading}>
        <RefreshCw size={12} className={loading ? 'spin' : ''} /> Recheck tools
      </button>
    </div>
  )
}
