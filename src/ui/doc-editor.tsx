// A document edited like a normal document, not as Markdown: what you see is what you edit. The text is
// read-only until its card is selected; then it takes typing, with a formatting toolbar on top. Changes
// save on their own shortly after you stop typing, and when you click away.
import React, { useEffect, useRef, useState } from 'react'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import type { Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Highlight from '@tiptap/extension-highlight'
import Image from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { Placeholder } from '@tiptap/extensions'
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

const SAVE_AFTER_MS = 500

const EXTENSIONS = [
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4] },
    // Don't add an empty paragraph after a closing list or heading; it would be saved as a gap.
    trailingNode: false,
    link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: 'noopener noreferrer', target: null } },
  }),
  Highlight,
  Image.configure({ allowBase64: true }),
  TaskList,
  TaskItem.configure({ nested: true }),
  TableKit.configure({ table: { resizable: false } }),
  Placeholder.configure({ placeholder: 'Start typing…' }),
]

type BlockStyle = 'p' | 'h1' | 'h2' | 'h3'

const STYLES: { value: BlockStyle; label: string }[] = [
  { value: 'p', label: 'Normal text' },
  { value: 'h1', label: 'Heading 1' },
  { value: 'h2', label: 'Heading 2' },
  { value: 'h3', label: 'Heading 3' },
]

export function DocEditor({
  html,
  editable,
  label,
  header,
  onSave,
}: {
  /** The document as stored. A change from outside (the agent rewrote it) replaces what's shown. */
  html: string
  /** The card is selected: the text takes typing and the toolbar shows. */
  editable: boolean
  label: string
  /** Shown at the top of the page, under the toolbar (the document's title). */
  header?: React.ReactNode
  onSave(html: string): void
}) {
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const lastSaved = useRef(html)
  const dirty = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const editorRef = useRef<Editor | null>(null)

  const flush = () => {
    window.clearTimeout(timer.current)
    const ed = editorRef.current
    if (!dirty.current || !ed || ed.isDestroyed) return
    dirty.current = false
    // Empty paragraphs left at the very end aren't part of the document.
    const next = ed.isEmpty ? '' : ed.getHTML().replace(/(?:<p><\/p>)+$/, '')
    if (next === lastSaved.current) return
    lastSaved.current = next
    onSaveRef.current(next)
  }
  const flushRef = useRef(flush)
  flushRef.current = flush

  const editor = useEditor({
    extensions: EXTENSIONS,
    content: html,
    editable,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: 'rich-body doc-editor-body nokey', 'aria-label': label, spellcheck: 'true' },
    },
    onUpdate: () => {
      dirty.current = true
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => flushRef.current(), SAVE_AFTER_MS)
    },
    onBlur: () => flushRef.current(),
  })
  editorRef.current = editor

  // Selecting the card makes the text editable; deselecting it saves what was typed.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    if (editor.isEditable !== editable) editor.setEditable(editable, false)
    if (!editable) flushRef.current()
  }, [editor, editable])

  // The document changed elsewhere (an agent rewrote it): show the new text unless you're mid-edit.
  useEffect(() => {
    if (!editor || editor.isDestroyed || html === lastSaved.current || dirty.current) return
    lastSaved.current = html
    editor.commands.setContent(html, { emitUpdate: false })
  }, [editor, html])

  useEffect(() => () => flushRef.current(), [])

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
      <div className="doc-toolbar-slot">{editable && editor && <DocToolbar editor={editor} />}</div>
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
