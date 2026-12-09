// Readable text for any file a card can show, so agents don't have to unzip Office XML just to read a file.
// Text as-is, .docx via mammoth, .xlsx via ExcelJS, .pdf via pdf.js text extraction, .pptx from the slide XML.
const fs = require('node:fs')
const path = require('node:path')

const TEXT_LIMIT_DEFAULT = 20_000
const TEXT_LIMIT_MAX = 100_000

function ext(p) {
  return path.extname(p).slice(1).toLowerCase()
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => {
      const code = Number(n)
      return code <= 0x10ffff ? String.fromCodePoint(code) : m
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => {
      const code = parseInt(n, 16)
      return code <= 0x10ffff ? String.fromCodePoint(code) : m
    })
    .replace(/&amp;/g, '&')
}

async function docxText(abs) {
  const mammoth = require('mammoth')
  const { value } = await mammoth.extractRawText({ path: abs })
  return value.replace(/\n{3,}/g, '\n\n').trim()
}

function cellText(v) {
  if (v === null || v === undefined) return ''
  if (typeof v !== 'object') return String(v)
  if (v instanceof Date) return v.toISOString()
  if ('result' in v) return cellText(v.result) // formula
  if ('richText' in v && Array.isArray(v.richText)) return v.richText.map((r) => r.text).join('')
  if ('text' in v) return String(v.text) // hyperlink
  if ('error' in v) return String(v.error)
  return ''
}

async function xlsxText(abs) {
  const ExcelJS = require('exceljs')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.readFile(abs)
  const out = []
  wb.eachSheet((ws) => {
    out.push(`## Sheet: ${ws.name}`)
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const cells = []
      for (let c = 1; c <= row.cellCount; c++) cells.push(cellText(row.getCell(c).value))
      out.push(`${rowNumber}\t${cells.join('\t')}`.replace(/\t+$/, ''))
    })
    out.push('')
  })
  return out.join('\n').trim()
}

async function pptxText(abs) {
  const JSZip = require('jszip')
  const zip = await JSZip.loadAsync(await fs.promises.readFile(abs))
  const slides = Object.keys(zip.files)
    .map((name) => ({ name, n: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1]) }))
    .filter((s) => s.n)
    .sort((a, b) => a.n - b.n)
  const out = []
  for (const s of slides) {
    const xml = await zip.file(s.name).async('string')
    // Each <a:p> paragraph's <a:t> runs make one line.
    const paras = [...xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
      .map((p) => [...p[0].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map((t) => decodeXmlEntities(t[1])).join(''))
      .filter((line) => line.trim())
    out.push(`## Slide ${s.n}`, ...paras, '')
  }
  return out.join('\n').trim()
}

async function pdfText(abs) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const data = new Uint8Array(await fs.promises.readFile(abs))
  const task = pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 })
  const doc = await task.promise
  const out = []
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i)
      const content = await page.getTextContent()
      let line = ''
      const lines = []
      for (const item of content.items) {
        if (!('str' in item)) continue
        line += item.str
        if (item.hasEOL) {
          lines.push(line)
          line = ''
        }
      }
      if (line) lines.push(line)
      out.push(`## Page ${i}`, ...lines.map((l) => l.trimEnd()), '')
    }
  } finally {
    // pdf.js 6: the loading task owns the document and its worker.
    await Promise.resolve(task.destroy()).catch(() => {})
  }
  return out.join('\n').trim()
}

async function isBinaryPrefix(abs) {
  const fh = await fs.promises.open(abs, 'r')
  try {
    const sample = Buffer.allocUnsafe(8000)
    const { bytesRead } = await fh.read(sample, 0, sample.length, 0)
    return sample.subarray(0, bytesRead).includes(0)
  } finally {
    await fh.close()
  }
}

/** Full readable text of a file (no paging). Throws for missing files. */
async function extractText(abs) {
  let st
  try {
    st = await fs.promises.stat(abs)
  } catch (err) {
    if (err?.code === 'ENOENT') throw new Error(`File not found: ${abs}`)
    throw err
  }
  if (st.isDirectory()) throw new Error(`${path.basename(abs)} is a folder, not a file.`)
  switch (ext(abs)) {
    case 'docx':
      return docxText(abs)
    case 'xlsx':
      return xlsxText(abs)
    case 'pptx':
      return pptxText(abs)
    case 'pdf':
      return pdfText(abs)
    default: {
      // Refuse obvious binaries without buffering huge files into memory.
      if (await isBinaryPrefix(abs)) throw new Error(`${path.basename(abs)} is a binary file Codeboard can't read as text.`)
      return fs.promises.readFile(abs, 'utf8')
    }
  }
}

/** A page of a file's text: { text, offset, total, hasMore }. */
async function readFileText(abs, { offset = 0, limit = TEXT_LIMIT_DEFAULT } = {}) {
  const full = await extractText(abs)
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const size = Math.min(TEXT_LIMIT_MAX, Math.max(1, Math.floor(Number(limit) || TEXT_LIMIT_DEFAULT)))
  const text = full.slice(start, start + size)
  return { path: abs, text, offset: start, total: full.length, hasMore: start + text.length < full.length }
}

module.exports = { readFileText }
