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
async function exportDocx(sd: SuperDoc): Promise<string> {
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
  // SuperDoc throws if its mode is changed before it reports ready.
  const readyRef = useRef(false)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const latest = useRef({ base64, editable, name })
  latest.current = { base64, editable, name }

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
      onReady: () => {
        if (sdRef.current !== sd) return
        readyRef.current = true
        // The card may have been activated or deactivated while the document loaded.
        if (latest.current.editable !== startEditable) sd.setDocumentMode(latest.current.editable ? 'editing' : 'viewing')
        // Layout passes right after loading aren't edits.
        window.setTimeout(() => (ready = true), 300)
      },
      onEditorUpdate: () => {
        if (!ready) return
        onChangeRef.current(() => exportDocx(sd))
      },
    })
    sdRef.current = sd
    return () => {
      sdRef.current = null
      readyRef.current = false
      sd.destroy()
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
