// Direct in-place HTML editor powered by TipTap (ProseMirror):
// edits text, headings, lists, tables (cells/rows/columns), images, videos,
// native visual charts (timeline/bar/flow), and live sandboxed HTML/API widget blocks right inside the card.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Mark, Node, mergeAttributes } from '@tiptap/core'
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor } from '@tiptap/react'
import type { NodeViewProps } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import Placeholder from '@tiptap/extension-placeholder'
import {
  BarChart3,
  Bold,
  Check,
  Code,
  Code2,
  Columns2,
  Heading3,
  ImagePlus,
  Italic,
  Link2,
  List,
  Pencil,
  Plus,
  Rows2,
  Table2,
  Trash2,
  Video,
  Workflow,
} from 'lucide-react'
import { buildCanvasHref, parseCanvasHref } from './canvas-model'
import type { CanvasElement } from './canvas-model'
import { ensureHtmlBody, parseVideoUrl } from './html-codec'
import {
  BarChartBlock,
  BoardImage,
  CanvasVideo,
  FlowBlock,
  LiveHtmlWidget,
  TimelineBlock,
} from './rich-body'
import type { LinkActivation } from './rich-body'

type EditorBridge = {
  boardId: string
  elementId: string
  elementsById: Map<string, CanvasElement>
  onActivateLink?: (act: LinkActivation) => void
}

const STARTER_WIDGET_HTML = `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--card)">
  <div>
    <div style="font-weight:600;font-size:13px">Live API / HTML Widget</div>
    <div id="status" style="font-size:12px;color:var(--muted-foreground)">Ready — edit HTML or ask AI to connect an API</div>
  </div>
  <button id="ping" style="padding:5px 10px;border-radius:6px;border:1px solid var(--border);background:var(--muted);cursor:pointer">Test</button>
</div>
<script>
  document.getElementById('ping').addEventListener('click', () => {
    document.getElementById('status').textContent = 'Updated at ' + new Date().toLocaleTimeString();
  });
</script>`

// ─── Custom TipTap Marks & Nodes ─────────────────────────────────────────────

const CanvasLinkMark = Mark.create({
  name: 'canvasLink',
  priority: 1000,
  inclusive: false,
  exitable: true,
  addAttributes() {
    return {
      href: { default: null },
      targetId: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-target-id'),
        renderHTML: (attrs) => (attrs.targetId ? { 'data-target-id': attrs.targetId } : {}),
      },
      rel: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-rel'),
        renderHTML: (attrs) => (attrs.rel ? { 'data-rel': attrs.rel } : {}),
      },
      qa: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-qa'),
        renderHTML: (attrs) => (attrs.qa ? { 'data-qa': attrs.qa } : {}),
      },
      webLink: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-web-link'),
        renderHTML: (attrs) => (attrs.webLink ? { 'data-web-link': attrs.webLink } : {}),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'a[href]' }, { tag: 'a[data-canvas-link]' }]
  },
  renderHTML({ HTMLAttributes }) {
    const href = String(HTMLAttributes.href || '')
    const targetId = HTMLAttributes['data-target-id'] as string | undefined
    const rel = HTMLAttributes['data-rel'] as string | undefined
    const qa = HTMLAttributes['data-qa'] as string | undefined
    const parsed = parseCanvasHref(href, rel)
    const finalTarget = targetId || parsed?.targetId
    const finalQa = [...new Set([...(parsed?.qaIds ?? []), ...(qa ? qa.split(',').filter(Boolean) : [])])]
    const finalRel = finalTarget ? rel || parsed?.relationship : undefined

    if (finalTarget || finalQa.length) {
      const kind = finalTarget && finalQa.length ? 'both' : finalTarget ? 'element' : 'question'
      const canonicalHref = buildCanvasHref({ targetId: finalTarget, qaIds: finalQa }) || href
      return [
        'a',
        mergeAttributes(HTMLAttributes, {
          href: canonicalHref,
          'data-canvas-link': 'true',
          'data-clink-kind': kind,
          ...(finalTarget ? { 'data-target-id': finalTarget } : {}),
          ...(finalRel ? { 'data-rel': finalRel } : {}),
          ...(finalQa.length ? { 'data-qa': finalQa.join(',') } : {}),
          class: `clink clink-${kind}`,
        }),
        0,
      ]
    }
    return [
      'a',
      mergeAttributes(HTMLAttributes, {
        href,
        'data-web-link': 'true',
        class: 'clink clink-web',
      }),
      0,
    ]
  },
})

function CanvasImageNodeView(props: NodeViewProps) {
  const bridge = props.extension.options.bridgeRef?.current as EditorBridge | undefined
  const src = String(props.node.attrs.src || '')
  const alt = String(props.node.attrs.alt || '')
  return (
    <NodeViewWrapper className="tiptap-media-node" data-drag-handle>
      <div className="tiptap-node-wrap">
        <BoardImage boardId={bridge?.boardId || ''} src={src} alt={alt} />
        <button
          type="button"
          className="iconbtn tiptap-node-del"
          title="Remove image"
          aria-label="Remove image"
          onClick={() => props.deleteNode()}
        >
          <Trash2 size={12} />
        </button>
      </div>
    </NodeViewWrapper>
  )
}

function createCanvasImageNode(bridgeRef: React.RefObject<EditorBridge>) {
  return Node.create({
    name: 'canvasImage',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: true,
    addOptions() {
      return { bridgeRef }
    },
    addAttributes() {
      return {
        src: { default: '' },
        alt: { default: '' },
      }
    },
    parseHTML() {
      return [{ tag: 'img[src]' }]
    },
    renderHTML({ HTMLAttributes }) {
      return ['img', mergeAttributes(HTMLAttributes)]
    },
    addNodeView() {
      return ReactNodeViewRenderer(CanvasImageNodeView)
    },
  })
}

function CanvasVideoNodeView(props: NodeViewProps) {
  const bridge = props.extension.options.bridgeRef?.current as EditorBridge | undefined
  const src = String(props.node.attrs.src || '')
  const title = String(props.node.attrs.title || '')
  return (
    <NodeViewWrapper className="tiptap-media-node">
      <div className="tiptap-node-wrap">
        <CanvasVideo boardId={bridge?.boardId || ''} src={src} title={title} />
        <button
          type="button"
          className="iconbtn tiptap-node-del"
          title="Remove video"
          aria-label="Remove video"
          onClick={() => props.deleteNode()}
        >
          <Trash2 size={12} />
        </button>
      </div>
    </NodeViewWrapper>
  )
}

function createCanvasVideoNode(bridgeRef: React.RefObject<EditorBridge>) {
  return Node.create({
    name: 'canvasVideo',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: true,
    addOptions() {
      return { bridgeRef }
    },
    addAttributes() {
      return {
        src: { default: '', parseHTML: (el) => el.getAttribute('data-src') || el.getAttribute('src') || '' },
        title: { default: '', parseHTML: (el) => el.getAttribute('data-title') || el.getAttribute('title') || '' },
      }
    },
    parseHTML() {
      return [{ tag: 'div[data-type="canvas-video"]' }, { tag: 'video[src]' }]
    },
    renderHTML({ HTMLAttributes }) {
      return [
        'div',
        {
          'data-type': 'canvas-video',
          'data-src': HTMLAttributes.src || '',
          'data-title': HTMLAttributes.title || '',
        },
      ]
    },
    addNodeView() {
      return ReactNodeViewRenderer(CanvasVideoNodeView)
    },
  })
}

function LiveWidgetNodeView(props: NodeViewProps) {
  const bridge = props.extension.options.bridgeRef?.current as EditorBridge | undefined
  const title = String(props.node.attrs.title || 'Live HTML Widget')
  const asset = props.node.attrs.asset ? String(props.node.attrs.asset) : undefined
  const code = props.node.attrs.code ? String(props.node.attrs.code) : undefined
  const height = Number(props.node.attrs.height) || 220

  return (
    <NodeViewWrapper className="tiptap-media-node">
      <div className="tiptap-node-wrap">
        <LiveHtmlWidget
          boardId={bridge?.boardId || ''}
          elementId={bridge?.elementId || ''}
          title={title}
          asset={asset}
          code={code}
          initialHeight={height}
          editable
          onChangeCode={(nextCode, nextTitle) => {
            props.updateAttributes({ code: nextCode, ...(nextTitle ? { title: nextTitle } : {}) })
          }}
          onPeekElement={(targetId, label, rect) => {
            bridge?.onActivateLink?.({
              elementId: bridge.elementId,
              label,
              parsed: { kind: 'element', targetId, qaIds: [] },
              rect,
            })
          }}
        />
        <button
          type="button"
          className="iconbtn tiptap-node-del"
          title="Remove widget"
          aria-label="Remove widget"
          onClick={() => props.deleteNode()}
        >
          <Trash2 size={12} />
        </button>
      </div>
    </NodeViewWrapper>
  )
}

function createLiveWidgetNode(bridgeRef: React.RefObject<EditorBridge>) {
  return Node.create({
    name: 'liveWidget',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: true,
    addOptions() {
      return { bridgeRef }
    },
    addAttributes() {
      return {
        title: { default: 'Live HTML Widget', parseHTML: (el) => el.getAttribute('data-title') || 'Live HTML Widget' },
        asset: { default: null, parseHTML: (el) => el.getAttribute('data-asset') },
        code: { default: null, parseHTML: (el) => el.getAttribute('data-code') },
        height: { default: 220, parseHTML: (el) => Number(el.getAttribute('data-height')) || 220 },
      }
    },
    parseHTML() {
      return [{ tag: 'div[data-type="live-widget"]' }]
    },
    renderHTML({ HTMLAttributes }) {
      const attrs: Record<string, string> = {
        'data-type': 'live-widget',
        'data-title': String(HTMLAttributes.title || 'Live HTML Widget'),
        'data-height': String(HTMLAttributes.height || 220),
      }
      if (HTMLAttributes.asset) attrs['data-asset'] = String(HTMLAttributes.asset)
      if (HTMLAttributes.code !== null && HTMLAttributes.code !== undefined) attrs['data-code'] = String(HTMLAttributes.code)
      return ['div', attrs]
    },
    addNodeView() {
      return ReactNodeViewRenderer(LiveWidgetNodeView)
    },
  })
}

function CanvasVizNodeView(props: NodeViewProps) {
  const bridge = props.extension.options.bridgeRef?.current as EditorBridge | undefined
  const kind = String(props.node.attrs.kind || 'bar')
  const raw = String(props.node.attrs.raw || '')
  const [editingData, setEditingData] = useState(false)

  return (
    <NodeViewWrapper className="tiptap-media-node">
      <div className="tiptap-node-wrap viz-editable-wrap">
        {kind === 'timeline' ? (
          <TimelineBlock
            text={raw}
            elementId={bridge?.elementId || ''}
            elementsById={bridge?.elementsById ?? new Map()}
            onActivateLink={bridge?.onActivateLink}
          />
        ) : kind === 'flow' ? (
          <FlowBlock
            text={raw}
            elementId={bridge?.elementId || ''}
            elementsById={bridge?.elementsById ?? new Map()}
            onActivateLink={bridge?.onActivateLink}
          />
        ) : (
          <BarChartBlock text={raw} />
        )}
        <div className="tiptap-viz-ctrls">
          <button
            type="button"
            className={`iconbtn${editingData ? ' active' : ''}`}
            title={editingData ? 'Hide chart data' : 'Edit chart rows'}
            aria-label={`Edit ${kind} chart`}
            onClick={() => setEditingData((v) => !v)}
          >
            <Pencil size={12} />
          </button>
          <button
            type="button"
            className="iconbtn"
            title="Remove chart"
            aria-label={`Remove ${kind} chart`}
            onClick={() => props.deleteNode()}
          >
            <Trash2 size={12} />
          </button>
        </div>
        {editingData && (
          <textarea
            className="ccard-textarea viz-data-ta"
            rows={Math.max(3, Math.min(10, raw.split('\n').length + 1))}
            value={raw}
            aria-label={`${kind} chart data`}
            placeholder={
              kind === 'timeline'
                ? 'Age | Label | el:target-id'
                : kind === 'flow'
                  ? 'Step A -> Step B : note'
                  : 'Category | 10'
            }
            onChange={(e) => props.updateAttributes({ raw: e.target.value })}
          />
        )}
      </div>
    </NodeViewWrapper>
  )
}

function createCanvasVizNode(bridgeRef: React.RefObject<EditorBridge>) {
  return Node.create({
    name: 'canvasViz',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: true,
    addOptions() {
      return { bridgeRef }
    },
    addAttributes() {
      return {
        kind: { default: 'bar', parseHTML: (el) => el.getAttribute('data-kind') || 'bar' },
        raw: { default: '', parseHTML: (el) => el.getAttribute('data-raw') || '' },
      }
    },
    parseHTML() {
      return [{ tag: 'div[data-type="canvas-viz"]' }]
    },
    renderHTML({ HTMLAttributes }) {
      return [
        'div',
        {
          'data-type': 'canvas-viz',
          'data-kind': String(HTMLAttributes.kind || 'bar'),
          'data-raw': String(HTMLAttributes.raw || ''),
        },
      ]
    },
    addNodeView() {
      return ReactNodeViewRenderer(CanvasVizNodeView)
    },
  })
}

// ─── Main Direct-Edit HTML Editor Component ──────────────────────────────────

export function RichEditor({
  boardId,
  elementId,
  elementTitle,
  body,
  elementsById,
  initialCoords,
  compact,
  onChange,
  onDone,
  onActivateLink,
  onAttachFiles,
  onTriggerLink,
}: {
  boardId: string
  elementId: string
  elementTitle: string
  body: string
  elementsById: Map<string, CanvasElement>
  initialCoords?: { x: number; y: number }
  compact?: boolean
  onChange: (nextHtml: string) => void
  onDone?: () => void
  onActivateLink?: (act: LinkActivation) => void
  onAttachFiles?: (files: File[]) => void
  onTriggerLink?: (selectedText: string, rect: DOMRect) => void
}) {
  const htmlContent = useMemo(() => ensureHtmlBody(body), [body])
  const lastEmittedRef = useRef<string>(htmlContent)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [urlPrompt, setUrlPrompt] = useState<'image' | 'video' | null>(null)
  const [urlValue, setUrlValue] = useState('')
  const [, forceBarTick] = useState(0)

  const bridgeRef = useRef<EditorBridge>({
    boardId,
    elementId,
    elementsById,
    onActivateLink,
  })
  bridgeRef.current = { boardId, elementId, elementsById, onActivateLink }

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        link: false,
        heading: { levels: [2, 3, 4] },
      }),
      CanvasLinkMark,
      Table.configure({ resizable: true }),
      TableRow,
      TableHeader,
      TableCell,
      createCanvasImageNode(bridgeRef),
      createCanvasVideoNode(bridgeRef),
      createLiveWidgetNode(bridgeRef),
      createCanvasVizNode(bridgeRef),
      Placeholder.configure({
        placeholder: 'Write directly, insert a table, drop an image/video, or use the AI bar below…',
      }),
    ],
    [],
  )

  const editor = useEditor(
    {
      extensions,
      content: htmlContent || '<p></p>',
      editorProps: {
        attributes: {
          class: 'rich-body rich-editor-content',
          'aria-label': `Direct editor for ${elementTitle}`,
          role: 'textbox',
          'aria-multiline': 'true',
        },
        handleKeyDown: (_view, event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            onDone?.()
            return true
          }
          if (event.key === 'Escape') {
            event.stopPropagation()
            onDone?.()
            return true
          }
          return false
        },
      },
      onUpdate: ({ editor: ed }) => {
        const next = ed.getHTML()
        const clean = next === '<p></p>' ? '' : next
        lastEmittedRef.current = clean
        onChange(clean)
      },
      onSelectionUpdate: () => {
        forceBarTick((n) => n + 1)
      },
    },
    [elementId],
  )

  // Place caret at exact double-clicked position on mount (accounting for the toolbar height added above the body).
  useEffect(() => {
    if (!editor) return
    const timer = window.setTimeout(() => {
      if (editor.isDestroyed) return
      if (initialCoords) {
        const barRect = toolbarRef.current?.getBoundingClientRect()
        const offsetY = barRect ? barRect.height + 6 : 0
        const pos = editor.view.posAtCoords({ left: initialCoords.x, top: initialCoords.y + offsetY })
        if (pos?.pos !== undefined) {
          editor.commands.focus(pos.pos)
          return
        }
      }
      editor.commands.focus('end')
    }, 15)
    return () => window.clearTimeout(timer)
  }, [editor, initialCoords])

  // Sync external updates (e.g., AI edits or right-click link mutations) without resetting cursor on own typing.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    if (htmlContent === lastEmittedRef.current) return
    lastEmittedRef.current = htmlContent
    editor.commands.setContent(htmlContent || '<p></p>', { emitUpdate: false })
  }, [editor, htmlContent])

  if (!editor) return null

  const inTable = editor.isActive('table')

  const insertUrlMedia = () => {
    const clean = urlValue.trim()
    if (!clean) return
    if (urlPrompt === 'image') {
      editor
        .chain()
        .focus()
        .insertContent({ type: 'canvasImage', attrs: { src: clean, alt: clean.split('/').pop() || 'Image' } })
        .run()
    } else if (urlPrompt === 'video') {
      const parsed = parseVideoUrl(clean)
      editor
        .chain()
        .focus()
        .insertContent({
          type: 'canvasVideo',
          attrs: { src: clean, title: parsed?.title || 'Video' },
        })
        .run()
    }
    setUrlValue('')
    setUrlPrompt(null)
  }

  return (
    <div className={`rich-editor-shell${compact ? ' compact' : ''}`}>
      <div ref={toolbarRef} className="ccard-editor-bar" role="toolbar" aria-label={`Formatting tools for ${elementTitle}`}>
        <button
          type="button"
          className={editor.isActive('bold') ? 'active' : ''}
          title="Bold"
          aria-label="Bold"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Bold size={12} />
        </button>
        <button
          type="button"
          className={editor.isActive('italic') ? 'active' : ''}
          title="Italic"
          aria-label="Italic"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Italic size={12} />
        </button>
        <button
          type="button"
          className={editor.isActive('code') ? 'active' : ''}
          title="Inline code"
          aria-label="Inline code"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleCode().run()}
        >
          <Code size={12} />
        </button>
        <button
          type="button"
          className={editor.isActive('heading', { level: 3 }) ? 'active' : ''}
          title="Heading"
          aria-label="Heading"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
        >
          <Heading3 size={12} />
        </button>
        <button
          type="button"
          className={editor.isActive('bulletList') ? 'active' : ''}
          title="Bullet list"
          aria-label="Bullet list"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
        >
          <List size={12} />
        </button>

        <span className="bar-sep" aria-hidden="true" />

        <button
          type="button"
          title="Insert editable table"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
        >
          <Table2 size={12} /> Table
        </button>
        <button
          type="button"
          title="Insert image (file or URL)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setUrlPrompt((cur) => (cur === 'image' ? null : 'image'))}
        >
          <ImagePlus size={12} /> Image
        </button>
        <button
          type="button"
          title="Insert video (MP4/WebM or YouTube/Vimeo/Loom)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setUrlPrompt((cur) => (cur === 'video' ? null : 'video'))}
        >
          <Video size={12} /> Video
        </button>
        <button
          type="button"
          title="Insert live HTML / API widget"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() =>
            editor
              .chain()
              .focus()
              .insertContent({
                type: 'liveWidget',
                attrs: { title: 'Live HTML Widget', code: STARTER_WIDGET_HTML, height: 140 },
              })
              .run()
          }
        >
          <Code2 size={12} /> Live HTML
        </button>
        <button
          type="button"
          title="Insert timeline visual"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() =>
            editor
              .chain()
              .focus()
              .insertContent({
                type: 'canvasViz',
                attrs: { kind: 'timeline', raw: 'Step 1 | First milestone |\nStep 2 | Second milestone |' },
              })
              .run()
          }
        >
          <Workflow size={12} />
        </button>
        <button
          type="button"
          title="Insert bar chart"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() =>
            editor
              .chain()
              .focus()
              .insertContent({
                type: 'canvasViz',
                attrs: { kind: 'bar', raw: 'Category A | 8\nCategory B | 5' },
              })
              .run()
          }
        >
          <BarChart3 size={12} />
        </button>

        {onTriggerLink && (
          <button
            type="button"
            title="Link selected text to another element"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const { from, to } = editor.state.selection
              const text = editor.state.doc.textBetween(from, to, ' ').trim()
              const coords = editor.view.coordsAtPos(from)
              onTriggerLink(text, new DOMRect(coords.left, coords.top, 1, 18))
            }}
          >
            <Link2 size={12} /> Link
          </button>
        )}

        {onDone && (
          <button type="button" className="done-btn" onClick={onDone}>
            <Check size={12} /> Done
          </button>
        )}
      </div>

      {inTable && (
        <div className="table-edit-bar" role="toolbar" aria-label="Table controls">
          <span className="table-bar-label">Table</span>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().addRowAfter().run()}
          >
            <Rows2 size={11} /> + Row
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().deleteRow().run()}
          >
            − Row
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().addColumnAfter().run()}
          >
            <Columns2 size={11} /> + Col
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().deleteColumn().run()}
          >
            − Col
          </button>
          <button
            type="button"
            className="danger-text"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editor.chain().focus().deleteTable().run()}
          >
            Delete table
          </button>
        </div>
      )}

      {urlPrompt && (
        <form
          className="media-insert-row"
          onSubmit={(e) => {
            e.preventDefault()
            insertUrlMedia()
          }}
        >
          <input
            autoFocus
            value={urlValue}
            placeholder={
              urlPrompt === 'image'
                ? 'Paste image URL or upload file…'
                : 'Paste YouTube / Vimeo / Loom / MP4 URL or upload video…'
            }
            onChange={(e) => setUrlValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setUrlPrompt(null)
              }
            }}
          />
          <button type="submit" className="done-btn" disabled={!urlValue.trim()}>
            <Plus size={12} /> Insert
          </button>
          {onAttachFiles && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
            >
              Upload file
            </button>
          )}
          <input
            ref={fileInputRef}
            type="file"
            hidden
            accept={urlPrompt === 'image' ? 'image/*' : 'video/*'}
            onChange={(e) => {
              const files = [...(e.target.files ?? [])]
              if (files.length && onAttachFiles) onAttachFiles(files)
              e.target.value = ''
              setUrlPrompt(null)
            }}
          />
        </form>
      )}

      <EditorContent editor={editor} />
    </div>
  )
}
