// Spreadsheet grid for .xlsx and .csv cards: Univer (open-source sheets core, Apache-2.0). Univer's own xlsx import
// and export are paid server features, so files are read and written in the main process with ExcelJS
// (electron/sheet-io.cjs); this grid exchanges the small SheetData shape with it. Loaded lazily (it's large).
import React, { useEffect, useRef } from 'react'
import { useForkSelection } from './card-selection'
import { CommandType, createUniver, LocaleType, mergeLocales } from '@univerjs/presets'
import type { FUniver } from '@univerjs/presets'
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core'
import sheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import '@univerjs/preset-sheets-core/lib/index.css'
import type { SheetData } from './bridge'

type Cell = SheetData['sheets'][number]['rows'][number][number]
type Range = { startRow: number; startColumn: number; endRow: number; endColumn: number }
type UCell = { v?: unknown; f?: string | null; s?: unknown }
type USheet = {
  id: string
  name: string
  cellData?: Record<string, Record<string, UCell>>
  columnData?: Record<string, { w?: number }>
  mergeData?: Range[]
  rowCount?: number
  columnCount?: number
}
type UWorkbook = { id: string; name?: string; sheetOrder: string[]; sheets: Record<string, USheet>; styles?: Record<string, { bl?: number; it?: number } | null> }

const STYLE_IDS = { b: { bl: 1 }, i: { it: 1 }, bi: { bl: 1, it: 1 } }

function colName(c: number): string {
  let s = ''
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

function parseRef(ref: string): { row: number; col: number } | undefined {
  const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(ref.trim())
  if (!m) return undefined
  let col = 0
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64)
  return { row: Number(m[2]) - 1, col: col - 1 }
}

function a1ToRange(a1: string): Range | undefined {
  const [a, b] = a1.split(':')
  const s = parseRef(a)
  const e = parseRef(b ?? a)
  return s && e ? { startRow: s.row, startColumn: s.col, endRow: e.row, endColumn: e.col } : undefined
}

const rangeToA1 = (r: Range) => `${colName(r.startColumn)}${r.startRow + 1}:${colName(r.endColumn)}${r.endRow + 1}`

/**
 * Univer places its popups (formula suggestions, dropdowns) with `position: fixed` at screen coordinates, inside a
 * portal element it renders in its own layout. On the board that element sits in a CSS-transformed card, which makes
 * the card the popups' containing block, so they land offset by the card's position (and scaled by the board zoom).
 * Univer finds the portal by id, so an element with the same id placed first in <body> receives them instead, in
 * plain screen coordinates. Returns a function that removes it.
 */
function hoistPopupRoot(host: HTMLElement): () => void {
  let twin: HTMLDivElement | null = null
  const hoist = () => {
    const inner = host.querySelector<HTMLElement>('[id^="univer-popup-portal"]')
    if (!inner) return false
    twin = document.createElement('div')
    twin.id = inner.id
    twin.className = 'univer-popup-root'
    document.body.prepend(twin)
    return true
  }
  if (hoist()) return () => twin?.remove()
  const watch = new MutationObserver(() => {
    if (hoist()) watch.disconnect()
  })
  watch.observe(host, { childList: true, subtree: true })
  return () => {
    watch.disconnect()
    twin?.remove()
  }
}

/** File shape → Univer workbook. */
function toWorkbook(data: SheetData, id: string): UWorkbook {
  const sheets: Record<string, USheet> = {}
  const order: string[] = []
  data.sheets.forEach((s, idx) => {
    const sid = `s${idx + 1}`
    const cellData: Record<string, Record<string, UCell>> = {}
    let maxCol = 0
    s.rows.forEach((row, r) => {
      row?.forEach((c, col) => {
        if (!c) return
        maxCol = Math.max(maxCol, col + 1)
        const style = c.b && c.i ? 'bi' : c.b ? 'b' : c.i ? 'i' : undefined
        ;(cellData[r] ??= {})[col] = {
          ...(c.v !== undefined ? { v: c.v } : {}),
          ...(c.f ? { f: `=${c.f}` } : {}),
          ...(style ? { s: style } : {}),
        }
      })
    })
    const columnData: Record<string, { w: number }> = {}
    s.colWidths?.forEach((w, i) => {
      if (w) columnData[i] = { w }
    })
    sheets[sid] = {
      id: sid,
      name: s.name,
      cellData,
      columnData,
      mergeData: (s.merges ?? []).map(a1ToRange).filter((r): r is Range => Boolean(r)),
      rowCount: Math.max(100, s.rows.length + 50),
      columnCount: Math.max(26, maxCol + 6),
    }
    order.push(sid)
  })
  return { id, name: 'Workbook', sheetOrder: order, sheets, styles: STYLE_IDS }
}

/** Univer workbook → file shape. */
function fromWorkbook(wb: UWorkbook): SheetData {
  const styleOf = (s: unknown) => (typeof s === 'string' ? wb.styles?.[s] : (s as { bl?: number; it?: number } | null | undefined))
  return {
    sheets: wb.sheetOrder
      .map((sid) => wb.sheets[sid])
      .filter(Boolean)
      .map((sheet) => {
        const rows: Cell[][] = []
        for (const [rk, cols] of Object.entries(sheet.cellData ?? {})) {
          const r = Number(rk)
          for (const [ck, cell] of Object.entries(cols ?? {})) {
            const c = Number(ck)
            const v = cell?.v
            const f = cell?.f ? String(cell.f).replace(/^=/, '') : undefined
            const st = styleOf(cell?.s)
            if ((v === undefined || v === null || v === '') && !f) continue
            ;(rows[r] ??= [])[c] = {
              ...(v !== undefined && v !== null && v !== '' ? { v: v as string | number | boolean } : {}),
              ...(f ? { f } : {}),
              ...(st?.bl ? { b: true as const } : {}),
              ...(st?.it ? { i: true as const } : {}),
            }
          }
        }
        const colWidths: number[] = []
        for (const [ck, col] of Object.entries(sheet.columnData ?? {})) if (col?.w) colWidths[Number(ck)] = Math.round(col.w)
        return {
          name: sheet.name,
          rows: Array.from(rows, (r) => (r ? Array.from(r, (c) => c ?? null) : [])),
          colWidths: Array.from(colWidths, (w) => w ?? 0),
          merges: (sheet.mergeData ?? []).map(rangeToA1),
        }
      }),
  }
}

/** Mutations that change what the file holds (not row auto-height, gridline colour or view state). */
function changesFile(id: string): boolean {
  return id.startsWith('sheet.mutation.') && !/auto-height|row-height|gridlines|theme-style|hidden|visible|default-style/.test(id)
}

/** What a drop can do to the open grid. */
export type SheetApi = {
  /** Write rows of cells starting at the selected cell (A1 if none). Numbers stay numbers. */
  insertCells(rows: string[][]): boolean
}

const cellValue = (s: string): string | number => (/^-?\d+(\.\d+)?$/.test(s.trim()) && s.trim().length < 16 ? Number(s.trim()) : s)

export default function SheetEditor({
  data,
  version,
  editable,
  onChange,
  onApi,
}: {
  data: SheetData
  /** Bumps when the file was reloaded from disk: the grid is rebuilt from `data`. */
  version: number
  editable: boolean
  /** Called on every edit with a function that reads the grid back into the file shape. */
  onChange(read: () => SheetData): void
  /** The grid's insert API while it's open (null once closed). */
  onApi?(api: SheetApi | null): void
}) {
  const host = useRef<HTMLDivElement>(null)
  const apiRef = useRef<FUniver | null>(null)
  const unitRef = useRef('')
  const applying = useRef(false)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onApiRef = useRef(onApi)
  onApiRef.current = onApi
  const fork = useForkSelection()
  const latest = useRef({ data, editable, fork })
  latest.current = { data, editable, fork }
  // The grid as last read back, and whether it was edited since. A save can still be waiting when the grid closes (one
  // was in flight), so closing reads it a last time and a later read gets that, never the data the grid opened with.
  const lastRead = useRef<SheetData | null>(null)
  const unread = useRef(false)

  const read = () => {
    const wb = apiRef.current?.getActiveWorkbook()
    if (wb) {
      lastRead.current = fromWorkbook(wb.save() as unknown as UWorkbook)
      unread.current = false
    }
    return lastRead.current ?? latest.current.data
  }

  const load = (api: FUniver) => {
    lastRead.current = null
    unread.current = false
    applying.current = true
    try {
      if (unitRef.current) api.disposeUnit(unitRef.current)
      unitRef.current = `wb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const wb = api.createWorkbook(toWorkbook(latest.current.data, unitRef.current) as never)
      wb.setEditable(latest.current.editable)
    } finally {
      applying.current = false
    }
  }

  useEffect(() => {
    const { univer, univerAPI } = createUniver({
      locale: LocaleType.EN_US,
      locales: { [LocaleType.EN_US]: mergeLocales(sheetsCoreEnUS) },
      darkMode: true,
      presets: [UniverSheetsCorePreset({ container: host.current!, disableAutoFocus: true })],
    })
    apiRef.current = univerAPI
    load(univerAPI)
    // Cell selections are painted on canvas. Keep the grid's own copy, paste and formatting actions.
    univerAPI.createMenu({
      id: 'codeboard.fork-selection',
      title: 'Fork selection',
      action: () => {
        const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet()
        const range = sheet?.getActiveRange()?.getRange()
        if (!sheet || !range) return
        const { startRow, endRow, startColumn, endColumn } = range
        const rows = Math.min(endRow, sheet.getLastRow()) - startRow + 1
        const cols = Math.min(endColumn, sheet.getLastColumn()) - startColumn + 1
        if (rows <= 0 || cols <= 0) return
        const cells = sheet.getRange(startRow, startColumn, rows, cols).getDisplayValues()
        latest.current.fork?.(cells.map(row => row.join('\t')).join('\n'))
      },
    }).appendTo(['contextMenu.mainArea', 'contextMenu.others'])
    onApiRef.current?.({
      insertCells(rows) {
        const wb = apiRef.current?.getActiveWorkbook()
        const sheet = wb?.getActiveSheet()
        const width = Math.max(0, ...rows.map((r) => r.length))
        if (!wb || !sheet || !rows.length || !width) return false
        const cell = sheet.getSelection()?.getCurrentCell()
        const startRow = Math.max(0, cell?.actualRow ?? 0)
        const startCol = Math.max(0, cell?.actualColumn ?? 0)
        const values = rows.map((r) => Array.from({ length: width }, (_, i) => cellValue(r[i] ?? '')))
        // A card that isn't active shows a read-only grid: the drop is an edit, so it's let through for this write.
        const was = latest.current.editable
        if (!was) wb.setEditable(true)
        try {
          const needRows = startRow + rows.length - sheet.getMaxRows()
          if (needRows > 0) sheet.insertRowsAfter(sheet.getMaxRows() - 1, needRows)
          const needCols = startCol + width - sheet.getMaxColumns()
          if (needCols > 0) sheet.insertColumnsAfter(sheet.getMaxColumns() - 1, needCols)
          sheet.getRange(startRow, startCol, rows.length, width).setValues(values)
        } finally {
          if (!was) wb.setEditable(false)
        }
        return true
      },
    })
    const unhoistPopups = hoistPopupRoot(host.current!)
    const sub = univerAPI.addEvent(univerAPI.Event.CommandExecuted, (ev) => {
      if (applying.current || ev.type !== CommandType.MUTATION || !changesFile(ev.id)) return
      unread.current = true
      onChangeRef.current(read)
    })
    return () => {
      onApiRef.current?.(null)
      sub.dispose()
      unhoistPopups()
      if (unread.current) read()
      apiRef.current = null
      unitRef.current = ''
      univer.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const shownVersion = useRef(version)
  useEffect(() => {
    if (version === shownVersion.current || !apiRef.current) return
    shownVersion.current = version
    load(apiRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version])

  useEffect(() => {
    apiRef.current?.getActiveWorkbook()?.setEditable(editable)
  }, [editable])

  return <div ref={host} className="sheet-grid nokey" />
}
