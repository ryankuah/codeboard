// A document edited like a normal document, not as Markdown: what you see is what you edit. The text is
// read-only until its card is selected; then it takes typing, with a formatting toolbar on top. Changes
// save on their own shortly after you stop typing, and when you click away.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Editor, EditorContent, mergeAttributes, useEditor, useEditorState } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Highlight from '@tiptap/extension-highlight'
import Image from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { Placeholder } from '@tiptap/extensions'
import { Markdown } from '@tiptap/markdown'
import {
  Bold,
  Highlighter,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  Redo2,
  Strikethrough,
  Table as TableIcon,
  Underline,
  Undo2,
} from 'lucide-react'
import { openExternalUrl } from './bridge'
import { SAVE_AFTER_MS } from './file-doc'

const IMAGE = Image.configure({ allowBase64: true })

/**
 * Images shown through `imageSrc`: a Markdown file's relative links (../../screens/login.png) are resolved to a URL the
 * app can load, while the link written in the file stays as it is.
 */
function imageWithSrc(imageSrc: { current?: (src: string) => string }, closing: { current: boolean }) {
  return Image.extend({
    // Tiptap's EditorContent drops node views as it unmounts, which redraws every node with this renderer for a
    // moment. A relative link would then be fetched against the app's own URL, so a closing editor leaves src out.
    // Saving (getHTML) happens before that and keeps the link.
    renderHTML({ HTMLAttributes }) {
      const attrs = mergeAttributes(this.options.HTMLAttributes, HTMLAttributes)
      if (!closing.current) return ['img', attrs]
      const { src: _drop, ...rest } = attrs
      return ['img', rest]
    },
    addNodeView() {
      return ({ node }) => {
        const img = document.createElement('img')
        const show = (n: typeof node) => {
          const src = String(n.attrs.src ?? '')
          const url = imageSrc.current ? imageSrc.current(src) : src
          if (url) img.src = url
          else img.removeAttribute('src')
          for (const key of ['alt', 'title'] as const) {
            if (n.attrs[key]) img.setAttribute(key, String(n.attrs[key]))
            else img.removeAttribute(key)
          }
        }
        show(node)
        return {
          dom: img,
          update: (n) => {
            if (n.type !== node.type) return false
            show(n)
            return true
          },
        }
      }
    },
  }).configure({ allowBase64: true })
}

const EXTENSIONS = [
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4] },
    // Don't add an empty paragraph after a closing list or heading; it would be saved as a gap.
    trailingNode: false,
    link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: 'noopener noreferrer', target: null } },
  }),
  Highlight,
  IMAGE,
  TaskList,
  TaskItem.configure({ nested: true }),
  TableKit.configure({ table: { resizable: false } }),
  Placeholder.configure({ placeholder: 'Start typing…' }),
  Markdown,
]

export type DocFormat = 'html' | 'markdown' | 'text'

/** Plain text → editor JSON: one paragraph per line, so a .txt file round-trips line for line. */
function textDoc(text: string) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  return { type: 'doc', content: lines.map((l) => ({ type: 'paragraph', content: l ? [{ type: 'text', text: l }] : [] })) }
}

function setDocContent(ed: Editor, value: string, format: DocFormat) {
  if (format === 'markdown') ed.commands.setContent(value, { emitUpdate: false, contentType: 'markdown' })
  else if (format === 'text') ed.commands.setContent(textDoc(value), { emitUpdate: false })
  else ed.commands.setContent(value, { emitUpdate: false })
}

function docValue(ed: Editor, format: DocFormat): string {
  if (format === 'markdown') return ed.isEmpty ? '' : ed.getMarkdown().replace(/\s+$/, '') + '\n'
  if (format === 'text') return ed.isEmpty ? '' : ed.getText({ blockSeparator: '\n' }).replace(/\s+$/, '') + '\n'
  // Empty paragraphs left at the very end aren't part of the document.
  return ed.isEmpty ? '' : ed.getHTML().replace(/(?:<p><\/p>)+$/, '')
}

// Conversions run a headless editor; its view is detached but Chromium still loads <img> elements, and a relative link
// (../../screens/login.png) would be fetched against the app's own URL. Images only need to exist in the document here.
const HEADLESS_EXTENSIONS = EXTENSIONS.map((e) =>
  e === IMAGE
    ? Image.extend({ addNodeView: () => () => ({ dom: document.createElement('span') }) }).configure({ allowBase64: true })
    : e,
)

/** A doc's HTML (an agent's content, an old board.json body) as file text: Markdown, or plain lines for .txt. */
export function htmlToFileText(html: string, format: Exclude<DocFormat, 'html'>): string {
  const ed = new Editor({ extensions: HEADLESS_EXTENSIONS, content: html })
  try {
    return docValue(ed, format)
  } finally {
    ed.destroy()
  }
}

type BlockStyle = 'p' | 'h1' | 'h2' | 'h3'

const STYLES: { value: BlockStyle; label: string }[] = [
  { value: 'p', label: 'Normal text' },
  { value: 'h1', label: 'Heading 1' },
  { value: 'h2', label: 'Heading 2' },
  { value: 'h3', label: 'Heading 3' },
]

export function DocEditor({
  html,
  value,
  format = 'html',
  version,
  editable,
  label,
  header,
  onSave,
  onChange,
  imageSrc,
  onEditor,
}: {
  /** Legacy (board-stored) documents: the HTML as stored. A change from outside replaces what's shown. */
  html?: string
  /** File-backed documents: the file's text, in `format`. */
  value?: string
  format?: DocFormat
  /** File-backed: bumps when the file was (re)loaded from disk; the editor then shows `value`. */
  version?: number
  /** The card is selected: the text takes typing and the toolbar shows. */
  editable: boolean
  label: string
  /** Shown at the top of the page, under the toolbar (the document's title). */
  header?: React.ReactNode
  /** Legacy mode: called with the HTML shortly after typing stops, and on blur. */
  onSave?(html: string): void
  /**
   * File mode: called on every edit with a function that serializes the file text, so a long document isn't turned into
   * Markdown on every keystroke, only when the file hook saves.
   */
  onChange?(read: () => string): void
  /** How to load an image the document links to (e.g. a link relative to the document's file). */
  imageSrc?(src: string): string
  /** The TipTap editor, once made (null when it goes away), for drops into the document. */
  onEditor?(editor: Editor | null): void
}) {
  const fileMode = value !== undefined
  const initial = fileMode ? value : html ?? ''
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const lastSaved = useRef(initial)
  const dirty = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const editorRef = useRef<Editor | null>(null)
  const imageSrcRef = useRef(imageSrc)
  imageSrcRef.current = imageSrc
  const closingRef = useRef(false)
  const extensions = useMemo(() => EXTENSIONS.map((e) => (e === IMAGE ? imageWithSrc(imageSrcRef, closingRef) : e)), [])

  const flush = () => {
    window.clearTimeout(timer.current)
    const ed = editorRef.current
    if (fileMode || !dirty.current || !ed || ed.isDestroyed) return
    dirty.current = false
    const next = docValue(ed, 'html')
    if (next === lastSaved.current) return
    lastSaved.current = next
    onSaveRef.current?.(next)
  }
  const flushRef = useRef(flush)
  flushRef.current = flush

  // File mode: the text as last serialized, and whether it was edited since. A save can still be waiting when the editor
  // closes, so closing serializes it a last time and a later read gets that.
  const lastRead = useRef(initial)
  const unread = useRef(false)
  const read = () => {
    const ed = editorRef.current
    if (ed && !ed.isDestroyed) {
      lastRead.current = docValue(ed, format)
      unread.current = false
    }
    return lastRead.current
  }
  const readRef = useRef(read)
  readRef.current = read
  const readLatest = () => readRef.current()

  const editor = useEditor({
    extensions,
    content: format === 'text' ? textDoc(initial) : initial,
    ...(format === 'markdown' ? { contentType: 'markdown' as const } : {}),
    editable,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: 'rich-body doc-editor-body nokey', 'aria-label': label, spellcheck: 'true' },
    },
    onUpdate: ({ editor: ed }) => {
      if (fileMode) {
        unread.current = true
        onChangeRef.current?.(readLatest)
        return
      }
      dirty.current = true
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => flushRef.current(), SAVE_AFTER_MS)
    },
    onBlur: () => flushRef.current(),
  })
  editorRef.current = editor
  const onEditorRef = useRef(onEditor)
  onEditorRef.current = onEditor
  useEffect(() => {
    onEditorRef.current?.(editor)
    return () => onEditorRef.current?.(null)
  }, [editor])

  // Selecting the card makes the text editable; deselecting it saves what was typed.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    if (editor.isEditable !== editable) editor.setEditable(editable, false)
    if (!editable) flushRef.current()
  }, [editor, editable])

  // Legacy: the document changed elsewhere (an agent rewrote it): show the new text unless you're mid-edit.
  useEffect(() => {
    if (fileMode || !editor || editor.isDestroyed || html === undefined || html === lastSaved.current || dirty.current) return
    lastSaved.current = html
    editor.commands.setContent(html, { emitUpdate: false })
  }, [editor, html, fileMode])

  // File mode: the file was (re)loaded from disk, so show it. The file hook only reloads when there are no unsaved edits.
  const shownVersion = useRef(version)
  useEffect(() => {
    if (!fileMode || !editor || editor.isDestroyed || version === shownVersion.current) return
    shownVersion.current = version
    setDocContent(editor, value ?? '', format)
    lastRead.current = value ?? ''
    unread.current = false
  }, [editor, version, value, format, fileMode])

  useEffect(() => () => flushRef.current(), [])
  // Layout cleanups run before EditorContent's componentWillUnmount: save first, then mark the editor closing.
  useLayoutEffect(
    () => () => {
      flushRef.current()
      if (unread.current) readRef.current()
      closingRef.current = true
    },
    [],
  )

  return (
    <div
      className="doc-editor"
      // Links never navigate the app; ⌘-click opens one in the browser.
      onClick={(e) => {
        const link = (e.target as HTMLElement).closest('a[href]') as HTMLAnchorElement | null
        if (!link) return
        e.preventDefault()
        if (e.metaKey || e.ctrlKey) void openExternalUrl(link.href)
      }}
    >
      {/* The toolbar's slot keeps its height when the toolbar is hidden, so selecting the card doesn't move the text. */}
      <div className="doc-toolbar-slot">{editable && editor && format !== 'text' && <DocToolbar editor={editor} />}</div>
      {header}
      <EditorContent editor={editor} />
    </div>
  )
}

function DocToolbar({ editor }: { editor: Editor }) {
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      style: (e.isActive('heading', { level: 1 }) ? 'h1' : e.isActive('heading', { level: 2 }) ? 'h2' : e.isActive('heading', { level: 3 }) ? 'h3' : 'p') as BlockStyle,
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      underline: e.isActive('underline'),
      strike: e.isActive('strike'),
      highlight: e.isActive('highlight'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      tasks: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      link: e.isActive('link'),
      href: (e.getAttributes('link').href as string | undefined) ?? '',
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  })
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkDraft, setLinkDraft] = useState('')
  const chain = () => editor.chain().focus()

  const setStyle = (value: BlockStyle) => {
    if (value === 'p') chain().setParagraph().run()
    else chain().setHeading({ level: Number(value.slice(1)) as 1 | 2 | 3 }).run()
  }

  const applyLink = () => {
    const href = linkDraft.trim()
    if (!href) chain().extendMarkRange('link').unsetLink().run()
    else chain().extendMarkRange('link').setLink({ href: /^[a-z][a-z0-9+.-]*:/i.test(href) ? href : `https://${href}` }).run()
    setLinkOpen(false)
  }

  const btn = (name: string, on: boolean, run: () => void, icon: React.ReactNode, disabled = false) => (
    <button
      type="button"
      className={on ? 'on' : ''}
      aria-label={name}
      aria-pressed={on}
      title={name}
      disabled={disabled}
      onClick={run}
    >
      {icon}
    </button>
  )

  return (
    <div
      className="doc-toolbar nodrag nokey"
      role="toolbar"
      aria-label="Formatting"
      // Keep the text selection while clicking the toolbar.
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest('select, input')) e.preventDefault()
      }}
    >
      {btn('Undo', false, () => chain().undo().run(), <Undo2 size={14} />, !state.canUndo)}
      {btn('Redo', false, () => chain().redo().run(), <Redo2 size={14} />, !state.canRedo)}
      <span className="doc-toolbar-sep" />
      <select aria-label="Text style" value={state.style} onChange={(e) => setStyle(e.target.value as BlockStyle)}>
        {STYLES.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </select>
      <span className="doc-toolbar-sep" />
      {btn('Bold', state.bold, () => chain().toggleBold().run(), <Bold size={14} />)}
      {btn('Italic', state.italic, () => chain().toggleItalic().run(), <Italic size={14} />)}
      {btn('Underline', state.underline, () => chain().toggleUnderline().run(), <Underline size={14} />)}
      {btn('Strikethrough', state.strike, () => chain().toggleStrike().run(), <Strikethrough size={14} />)}
      {btn('Highlight', state.highlight, () => chain().toggleHighlight().run(), <Highlighter size={14} />)}
      {btn(
        'Link',
        state.link || linkOpen,
        () => {
          setLinkDraft(state.href)
          setLinkOpen((v) => !v)
        },
        <Link2 size={14} />,
      )}
      <span className="doc-toolbar-sep" />
      {btn('Bulleted list', state.bullet, () => chain().toggleBulletList().run(), <List size={14} />)}
      {btn('Numbered list', state.ordered, () => chain().toggleOrderedList().run(), <ListOrdered size={14} />)}
      {btn('Checklist', state.tasks, () => chain().toggleTaskList().run(), <ListChecks size={14} />)}
      {btn('Quote', state.quote, () => chain().toggleBlockquote().run(), <Quote size={14} />)}
      {btn('Insert table', false, () => chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), <TableIcon size={14} />, state.table)}
      {state.table && (
        <span className="doc-toolbar-group" aria-label="Table">
          <button type="button" onClick={() => chain().addRowAfter().run()}>
            + Row
          </button>
          <button type="button" onClick={() => chain().addColumnAfter().run()}>
            + Column
          </button>
          <button type="button" onClick={() => chain().deleteRow().run()}>
            − Row
          </button>
          <button type="button" onClick={() => chain().deleteColumn().run()}>
            − Column
          </button>
          <button type="button" onClick={() => chain().deleteTable().run()}>
            Delete table
          </button>
        </span>
      )}
      {linkOpen && (
        <span className="doc-link-field">
          <input
            aria-label="Link address"
            placeholder="Paste a link, Enter to apply"
            value={linkDraft}
            autoFocus
            onChange={(e) => setLinkDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') {
                e.preventDefault()
                applyLink()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setLinkOpen(false)
                editor.commands.focus()
              }
            }}
          />
        </span>
      )}
    </div>
  )
}
