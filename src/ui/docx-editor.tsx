// Word documents (.docx) edited with SuperDoc 1.x (AGPL-3.0; see THIRD_PARTY_LICENSES.md). SuperDoc 2.x needs the
// proprietary @superdoc/docx-engine, which may not be redistributed, so stay on 1.x. Edits are written back as
// DOCX bytes; SuperDoc keeps the OOXML, so formatting it doesn't show survives. Loaded lazily (it's large).
import React, { useEffect, useId, useRef } from 'react'
import { SuperDoc } from 'superdoc'
import 'superdoc/style.layered.css'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

// When SuperDoc can't export a document it emits "exception" and returns the bytes it was opened with, which would
// silently write the old document over the user's edits. Treat that as a failed save so the card says so.
// A save the card starts as it closes (the unmount flush) still needs the editor, so a closed editor stays alive
// briefly and until any export in flight has finished; only then is it destroyed.
const CLOSE_GRACE_MS = 1500
type Instance = { sd: SuperDoc; destroyed: boolean; exporting: Promise<unknown> | null }

async function exportDocx(inst: Instance): Promise<string> {
  if (inst.destroyed) throw new Error("the Word editor was closed before it could save. Reopen the card to keep editing")
  const run = exportFrom(inst.sd)
  inst.exporting = run
  try {
    return await run
  } finally {
    if (inst.exporting === run) inst.exporting = null
  }
}

async function exportFrom(sd: SuperDoc): Promise<string> {
  let failure: unknown
  const onException = (payload: { error?: unknown }) => {
    failure ??= payload?.error ?? new Error('export failed')
  }
  sd.on('exception', onException)
  try {
    const blob = await sd.export({ triggerDownload: false })
    if (failure) throw failure
    if (!(blob instanceof Blob)) throw new Error('export returned nothing')
    return blobToBase64(blob)
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    throw new Error(`the Word editor couldn't write this file (${why}). Your edits are still in the editor.`)
  } finally {
    sd.off('exception', onException)
  }
}

export default function DocxEditor({
  base64,
  version,
  name,
  editable,
  onChange,
}: {
  /** The file's bytes. Shown on mount, and again whenever `version` changes (the file was reloaded from disk). */
  base64: string
  version: number
  name: string
  editable: boolean
  /** Called on every edit with a function that exports the document (base64 DOCX bytes). */
  onChange(exportDocx: () => Promise<string>): void
}) {
  // SuperDoc 1.x takes the toolbar as an element id.
  const toolbarId = `docx-toolbar-${useId().replace(/[^\w-]/g, '')}`
  const host = useRef<HTMLDivElement>(null)
  const sdRef = useRef<SuperDoc | null>(null)
  const instRef = useRef<Instance | null>(null)
  // SuperDoc throws if its mode is changed before it reports ready.
  const readyRef = useRef(false)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const latest = useRef({ base64, editable, name })
  latest.current = { base64, editable, name }

  // Declared before the editor effect so that on unmount its cleanup runs first and the editor effect can tell an
  // unmount (keep the editor for the closing save) from a reload (destroy now; reloads only happen without edits).
  const unmounting = useRef(false)
  useEffect(() => {
    unmounting.current = false
    return () => {
      unmounting.current = true
    }
  }, [])

  useEffect(() => {
    let ready = false
    readyRef.current = false
    const startEditable = latest.current.editable
    const file = new File([base64ToBytes(latest.current.base64)], latest.current.name, { type: DOCX_MIME })
    const sd = new SuperDoc({
      selector: host.current!,
      toolbar: toolbarId,
      document: file,
      documentMode: startEditable ? 'editing' : 'viewing',
      // SuperDoc reports each opened document to its servers by default; Codeboard keeps documents local.
      telemetry: { enabled: false },
      // The page follows the card's width (never larger than its real size), so the whole line is in view, and the
      // toolbar tucks buttons that don't fit the card (not the window) into its overflow menu.
      zoom: { mode: 'fit-width', initial: 65, fitWidth: { min: 25, max: 100, padding: 28 } },
      modules: { toolbar: { responsiveToContainer: true } },
      onReady: () => {
        if (sdRef.current !== sd) return
        readyRef.current = true
        // The card may have been activated or deactivated while the document loaded.
        if (latest.current.editable !== startEditable) sd.setDocumentMode(latest.current.editable ? 'editing' : 'viewing')
        // Layout passes right after loading aren't edits.
        window.setTimeout(() => (ready = true), 300)
      },
      onEditorUpdate: () => {
        if (!ready || !instRef.current || instRef.current.sd !== sd) return
        const inst = instRef.current
        onChangeRef.current(() => exportDocx(inst))
      },
    })
    const inst: Instance = { sd, destroyed: false, exporting: null }
    instRef.current = inst
    sdRef.current = sd
    return () => {
      sdRef.current = null
      readyRef.current = false
      if (instRef.current === inst) instRef.current = null
      const destroy = () => {
        inst.destroyed = true
        sd.destroy()
      }
      if (!unmounting.current) {
        destroy()
        return
      }
      window.setTimeout(() => void Promise.resolve(inst.exporting).catch(() => {}).finally(destroy), CLOSE_GRACE_MS)
    }
  }, [version])

  useEffect(() => {
    if (readyRef.current) sdRef.current?.setDocumentMode(editable ? 'editing' : 'viewing')
  }, [editable])

  return (
    <div className="docx-editor nokey">
      <div id={toolbarId} className="docx-toolbar" hidden={!editable} />
      <div ref={host} className="docx-page" />
    </div>
  )
}
