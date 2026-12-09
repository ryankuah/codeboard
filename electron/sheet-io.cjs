// Sheets on disk: .xlsx via ExcelJS (Univer's own xlsx import/export is a paid server feature) and .csv as text.
// The renderer's Univer grid exchanges a small JSON shape with these functions:
//   { sheets: [{ name, rows: Array<Array<{ v?: string|number|boolean, f?: string, b?: true, i?: true } | null>>,
//                colWidths?: number[], merges?: string[] }] }
// Writing an existing .xlsx updates its cells in place, so styles, other sheets' formatting and workbook settings that
// the grid doesn't model survive the round trip.
const fs = require('node:fs')
const path = require('node:path')

function ext(p) {
  return path.extname(p).slice(1).toLowerCase()
}

// ─── CSV ───

function parseCsv(text) {
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += ch
  }
  if (cell || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function asCell(raw) {
  if (raw === '') return null
  const n = Number(raw)
  return raw.trim() !== '' && Number.isFinite(n) && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(raw.trim()) ? { v: n } : { v: raw }
}

// ─── XLSX ───

function cellValue(v) {
  if (v === null || v === undefined) return undefined
  if (typeof v !== 'object') return v
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  if ('richText' in v) return v.richText.map((r) => r.text).join('')
  if ('text' in v) return String(v.text)
  if ('error' in v) return String(v.error)
  if ('result' in v) return cellValue(v.result)
  return undefined
}

/** A cell's formula without the leading "=" (shared formulas come back translated to this cell). */
function formulaOf(cell) {
  try {
    const f = cell.formula
    return f ? String(f).replace(/^=/, '') : undefined
  } catch {
    return undefined
  }
}

async function readSheet(abs) {
  if (ext(abs) === 'csv') {
    const rows = parseCsv(fs.readFileSync(abs, 'utf8')).map((r) => r.map(asCell))
    return { sheets: [{ name: path.basename(abs, '.csv') || 'Sheet1', rows }] }
  }
  const ExcelJS = require('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(abs)
  const sheets = []
  wb.eachSheet((ws) => {
    const rows = []
    ws.eachRow({ includeEmpty: true }, (row, r) => {
      const out = []
      row.eachCell({ includeEmpty: true }, (cell, c) => {
        const formula = formulaOf(cell)
        const value = cellValue(cell.value)
        const font = cell.font || {}
        if (value === undefined && !formula) {
          out[c - 1] = null
          return
        }
        out[c - 1] = {
          ...(value !== undefined ? { v: value } : {}),
          ...(formula ? { f: formula } : {}),
          ...(font.bold ? { b: true } : {}),
          ...(font.italic ? { i: true } : {}),
        }
      })
      rows[r - 1] = out
    })
    const colWidths = []
    for (let c = 1; c <= ws.columnCount; c++) {
      const w = ws.getColumn(c).width
      if (w) colWidths[c - 1] = Math.round(w * 7 + 5) // Excel character units → pixels (approx.)
    }
    const merges = Object.keys(ws._merges || {}).map((k) => ws._merges[k].range).filter(Boolean)
    sheets.push({ name: ws.name, rows: Array.from(rows, (r) => r ?? []), colWidths, merges })
  })
  if (!sheets.length) sheets.push({ name: 'Sheet1', rows: [] })
  return { sheets }
}

function writeAtomicBuffer(abs, buf) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`)
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, abs)
}

/** Serialize grid JSON to bytes for `abs` (.csv text, or .xlsx updated in place when the file exists). */
async function sheetBytes(abs, data) {
  const sheets = Array.isArray(data?.sheets) && data.sheets.length ? data.sheets : [{ name: 'Sheet1', rows: [] }]
  if (ext(abs) === 'csv') {
    const rows = sheets[0].rows || []
    const text = rows.map((r) => (r || []).map((c) => csvCell(c?.v ?? '')).join(',')).join('\n') + '\n'
    return Buffer.from(text, 'utf8')
  }
  const ExcelJS = require('exceljs')
  const wb = new ExcelJS.Workbook()
  if (fs.existsSync(abs)) await wb.xlsx.readFile(abs)
  const keep = new Set(sheets.map((s) => s.name))
  for (const ws of [...wb.worksheets]) if (!keep.has(ws.name)) wb.removeWorksheet(ws.id)
  for (const s of sheets) {
    const ws = wb.getWorksheet(s.name) || wb.addWorksheet(s.name)
    const rows = s.rows || []
    const maxRow = Math.max(rows.length, ws.rowCount)
    for (let r = 1; r <= maxRow; r++) {
      const src = rows[r - 1] || []
      const row = ws.getRow(r)
      const maxCol = Math.max(src.length, row.cellCount)
      for (let c = 1; c <= maxCol; c++) {
        const d = src[c - 1]
        const cell = row.getCell(c)
        // Only touch cells the grid changed, so what it doesn't model (dates, links, rich text, number formats) survives.
        const curF = formulaOf(cell)
        const curV = cellValue(cell.value)
        const wantF = d?.f ? String(d.f).replace(/^=/, '') : undefined
        const wantV = d?.v
        if (!d || (wantV === undefined && !wantF)) {
          if (curF || curV !== undefined) cell.value = null
          continue
        }
        if (wantF) {
          const staleResult = wantV !== undefined && String(curV) !== String(wantV)
          if (wantF !== curF || staleResult) cell.value = { formula: wantF, ...(wantV !== undefined ? { result: wantV } : {}) }
        } else if (curF || String(curV) !== String(wantV) || typeof curV !== typeof wantV) {
          cell.value = wantV
        }
        if (Boolean(d.b) !== Boolean(cell.font?.bold) || Boolean(d.i) !== Boolean(cell.font?.italic)) {
          cell.font = { ...(cell.font || {}), bold: Boolean(d.b), italic: Boolean(d.i) }
        }
      }
      row.commit?.()
    }
    ;(s.colWidths || []).forEach((px, i) => {
      if (px) ws.getColumn(i + 1).width = Math.max(2, Math.round((px - 5) / 7))
    })
  }
  if (!wb.worksheets.length) wb.addWorksheet('Sheet1')
  // Cached formula results may be stale for cells the grid didn't recalculate: have Excel recalculate on open.
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true }
  return Buffer.from(await wb.xlsx.writeBuffer())
}

async function writeSheet(abs, data) {
  const buf = await sheetBytes(abs, data)
  writeAtomicBuffer(abs, buf)
  return buf
}

/** Bytes of a new, empty workbook (for New ▸ Sheet). */
async function emptyWorkbookBytes() {
  const ExcelJS = require('exceljs')
  const wb = new ExcelJS.Workbook()
  wb.addWorksheet('Sheet1')
  return Buffer.from(await wb.xlsx.writeBuffer())
}

module.exports = { readSheet, writeSheet, sheetBytes, emptyWorkbookBytes, parseCsv }
