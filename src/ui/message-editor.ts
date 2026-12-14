// A plain text document with atomic inline references. Persist readable text and the title's
// position, so transcripts and agent prompts work without knowing about the editor.
import { Schema, Fragment, Slice } from '@tiptap/pm/model'
import type { Node as PMNode } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { EditorView } from '@tiptap/pm/view'
import { history, undo, redo } from '@tiptap/pm/history'
import { keymap } from '@tiptap/pm/keymap'
import type { Board, Draft, MessageRef } from '../core/model'
import { cardOf, cardLink } from '../core/model'
import { replaceCardLinks } from '../core/links'
import { cardRefOf } from './card-ref'

const schema = new Schema({
  nodes: {
    doc: { content: 'inline*', whitespace: 'pre' },
    text: { group: 'inline' },
    reference: {
      inline: true, group: 'inline', atom: true, selectable: false, attrs: { ref: {} },
      leafText: (node) => node.attrs.ref.title,
      toDOM: (node) => {
        const { title } = node.attrs.ref as MessageRef
        return ['span', { class: 'ref-pill', title, contenteditable: 'false' },
          ['span', title], ['button', { type: 'button', class: 'ref-x', 'aria-label': 'Remove reference ' + title }, '×']]
      },
    },
  },
})

export function inlineParts({ text, refs }: Draft): (string | MessageRef)[] {
  const parts: (string | MessageRef)[] = []
  let pos = 0
  for (const r of refs ?? []) {
    if (r.offset === undefined || r.offset < pos || !text.startsWith(r.title, r.offset)) continue
    if (pos < r.offset) parts.push(text.slice(pos, r.offset))
    parts.push(r)
    pos = r.offset + r.title.length
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return parts
}

function nodes(draft: Draft) {
  return inlineParts(draft).map((part) => typeof part === 'string' ? schema.text(part) : schema.node('reference', { ref: part }))
}

export function readDraft(doc: PMNode): Draft {
  let text = ''
  const refs: MessageRef[] = []
  doc.forEach((node) => {
    if (node.isText) text += node.text
    else {
      refs.push({ ...node.attrs.ref, offset: text.length })
      text += node.attrs.ref.title
    }
  })
  return { text, ...(refs.length ? { refs } : {}) }
}

function pasted(text: string, board?: Board) {
  const refs: MessageRef[] = []
  const value = replaceCardLinks(text, (link, id, offset) => {
    const card = board && cardOf(board, id)
    if (!card || card.archived) return link
    const ref = cardRefOf(card)
    refs.push({ ...ref, offset })
    return ref.title
  })
  return new Slice(Fragment.from(nodes({ text: value, refs })), 0, 0)
}

export function insertRefs(view: EditorView, refs: MessageRef[], point?: { x: number; y: number }) {
  if (!refs.length) return
  const tr = view.state.tr
  const hit = point && view.posAtCoords({ left: point.x, top: point.y })
  if (hit) tr.setSelection(TextSelection.create(tr.doc, hit.pos))
  const { from, to } = tr.selection
  const content: PMNode[] = []
  const before = tr.doc.textBetween(0, from)
  const after = tr.doc.textBetween(to, tr.doc.content.size)
  for (const ref of refs) {
    if (content.length || /\S$/.test(before)) content.push(schema.text(' '))
    content.push(schema.node('reference', { ref }))
  }
  if (!after || /^[\p{L}\p{N}]/u.test(after)) content.push(schema.text(' '))
  view.dispatch(tr.replaceSelection(new Slice(Fragment.from(content), 0, 0)).scrollIntoView())
  view.focus()
}

export function removeRef(view: EditorView, ref: MessageRef) {
  const tr = view.state.tr
  view.state.doc.forEach((node, pos) => {
    const r = node.attrs.ref
    if (r?.id === ref.id && r.kind === ref.kind) tr.delete(tr.mapping.map(pos), tr.mapping.map(pos + 1))
  })
  view.dispatch(tr)
  view.focus()
}

export function editorState(draft?: Draft) {
  const doc = schema.node('doc', null, draft ? nodes(draft) : [])
  return EditorState.create({
    doc, selection: TextSelection.atEnd(doc),
    plugins: [history(), keymap({ 'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo })],
  })
}

export function createMessageEditor(parent: HTMLElement, draft: Draft | undefined, callbacks: {
  board(): Board | undefined
  change(draft: Draft): void
  send(steer: boolean): void
  commandKey(e: KeyboardEvent): boolean
}) {
  const view = new EditorView(parent, {
    state: editorState(draft),
    attributes: { role: 'textbox', 'aria-label': 'Message', 'aria-multiline': 'true', class: 'message-editor nowheel' },
    dispatchTransaction(this: EditorView, tr) {
      this.updateState(this.state.apply(tr))
      if (tr.docChanged) callbacks.change(readDraft(this.state.doc))
    },
    handleKeyDown(view, e) {
      if (e.isComposing || view.composing) return false
      if (callbacks.commandKey(e)) return true
      if (e.key !== 'Enter') return false
      if (e.shiftKey) view.dispatch(view.state.tr.insertText('\n').scrollIntoView())
      else callbacks.send(e.metaKey || e.ctrlKey)
      return true
    },
    handleDOMEvents: {
      click(view, event) {
        const pill = (event.target as Element).closest('.ref-x')?.parentElement
        if (!pill) return false
        event.preventDefault()
        const pos = view.posAtDOM(pill, 0, -1)
        if (view.state.doc.nodeAt(pos)?.type === schema.nodes.reference) {
          view.dispatch(view.state.tr.delete(pos, pos + 1))
          view.focus()
        }
        return true
      },
    },
    clipboardTextSerializer(slice) {
      return slice.content.textBetween(0, slice.content.size, '', (node) => {
        const ref = node.attrs.ref as MessageRef
        return ref.kind === 'drawing' ? ref.title : '[' + ref.title + '](' + cardLink(ref.id) + ')'
      })
    },
    handlePaste(view, event) {
      const text = event.clipboardData?.getData('text/plain')
      if (text) view.dispatch(view.state.tr.replaceSelection(pasted(text.replace(/\r\n?/g, '\n'), callbacks.board())).scrollIntoView())
      return true
    },
  })
  // SuperDoc's window-level input bridge redirects keystrokes from any other editable
  // .ProseMirror element to its Word document. The composer has its own styles and identity.
  view.dom.classList.remove('ProseMirror')
  return view
}
