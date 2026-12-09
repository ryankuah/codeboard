// Code and other text files, edited with CodeMirror 6. The language comes from the file extension.
import React, { useEffect, useRef } from 'react'
import { Compartment, EditorState } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, defaultHighlightStyle, foldGutter, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { oneDark } from '@codemirror/theme-one-dark'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'

function languageFor(ext: string): Extension {
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript()
    case 'jsx':
      return javascript({ jsx: true })
    case 'ts':
    case 'mts':
    case 'cts':
      return javascript({ typescript: true })
    case 'tsx':
      return javascript({ jsx: true, typescript: true })
    case 'json':
    case 'jsonc':
      return json()
    case 'css':
    case 'scss':
    case 'less':
      return css()
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg':
    case 'vue':
    case 'svelte':
      return html()
    case 'md':
    case 'markdown':
      return markdown()
    case 'py':
      return python()
    default:
      return []
  }
}

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px', backgroundColor: 'var(--bg)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', borderRight: '1px solid var(--line)' },
  '&.cm-focused': { outline: 'none' },
})

export function CodeEditor({
  value,
  version,
  ext,
  editable,
  label,
  onChange,
}: {
  /** The file's text. Shown on mount, and again whenever `version` changes (the file was reloaded from disk). */
  value: string
  version: number
  ext: string
  editable: boolean
  label: string
  /** Called on every edit with a function that reads the text, so a long file isn't copied out on every keystroke. */
  onChange(read: () => string): void
}) {
  const host = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  // Settings that change while the editor is open. They're reconfigured in place: making a new editor would start
  // again from `value`, the text as last loaded or saved, and drop what was typed since.
  const conf = useRef({ editable: new Compartment(), language: new Compartment(), label: new Compartment() })
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const applying = useRef(false)
  const shownVersion = useRef(version)
  const latest = useRef({ value, editable, ext, label })
  latest.current = { value, editable, ext, label }

  useEffect(() => {
    const { editable: editableConf, language: languageConf, label: labelConf } = conf.current
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          foldGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          oneDark,
          theme,
          languageConf.of(languageFor(latest.current.ext)),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          labelConf.of(EditorView.contentAttributes.of({ 'aria-label': latest.current.label })),
          editableConf.of([EditorView.editable.of(latest.current.editable), EditorState.readOnly.of(!latest.current.editable)]),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged || applying.current) return
            const { doc } = u.state
            onChangeRef.current(() => doc.toString())
          }),
        ],
      }),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: conf.current.editable.reconfigure([EditorView.editable.of(editable), EditorState.readOnly.of(!editable)]),
    })
  }, [editable])

  useEffect(() => {
    viewRef.current?.dispatch({ effects: conf.current.language.reconfigure(languageFor(ext)) })
  }, [ext])

  useEffect(() => {
    viewRef.current?.dispatch({ effects: conf.current.label.reconfigure(EditorView.contentAttributes.of({ 'aria-label': label })) })
  }, [label])

  // The file was reloaded from disk: replace the text (the file hook only reloads when there are no unsaved edits).
  useEffect(() => {
    const view = viewRef.current
    if (!view || version === shownVersion.current) return
    shownVersion.current = version
    if (view.state.doc.toString() === value) return
    applying.current = true
    try {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
    } finally {
      applying.current = false
    }
  }, [version, value])

  return <div ref={host} className="code-file-editor nokey" />
}
