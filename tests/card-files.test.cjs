// The main-process side of file-backed cards: atomic writes that the watcher recognises as the app's own, outside
// changes and deletions reported to cards, exclusive new-file names, the .gitignore rule for .codeboard/files/,
// sheets through ExcelJS that keep what the grid doesn't model, and readable text for agents (file_read).
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const ExcelJS = require('exceljs')
const JSZip = require('jszip')
const { createCardFileService, ensureFilesTracked } = require('../electron/card-files.cjs')
const { readSheet, sheetBytes, parseCsv } = require('../electron/sheet-io.cjs')
const { readFileText } = require('../electron/file-text.cjs')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cb-files-'))

/** A one-page PDF showing `text`. */
function tinyPdf(text) {
  const stream = `BT /F1 24 Tf 40 70 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets = objs.map((o, i) => {
    const at = out.length
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
    return at
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  return out + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

async function until(pred, what, ms = 3000) {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('watcher: the app’s own saves are silent; outside writes, deletions and restores are reported', async () => {
  const dir = tmp()
  const file = path.join(dir, 'notes.md')
  fs.writeFileSync(file, 'one\n')
  const events = []
  const svc = createCardFileService({ emit: (e) => events.push(e) })
  try {
    assert.deepEqual(svc.watch({ path: file }), { ok: true })
    const first = svc.read({ path: file })
    assert.equal(first.text, 'one\n')

    // Our own atomic save: no event, and no temp file left behind.
    const saved = svc.write({ path: file, text: 'two\n' })
    assert.notEqual(saved.hash, first.hash)
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(events, [], 'own save is not reported')
    assert.deepEqual(fs.readdirSync(dir), ['notes.md'])

    // A write from another program (an agent's Edit tool) is reported with the new content hash.
    fs.writeFileSync(file, 'three\n')
    await until(() => events.length === 1, 'outside change')
    assert.equal(events[0].type, 'changed')
    assert.equal(events[0].path, file)
    assert.equal(events[0].hash, svc.read({ path: file }).hash)

    // A write by the app on behalf of someone else (board sync, card_update) is reported when asked to.
    svc.write({ path: file, text: 'four\n', notify: true })
    assert.equal(events.at(-1).type, 'changed')

    fs.rmSync(file)
    await until(() => events.at(-1).type === 'missing', 'missing')
    fs.writeFileSync(file, 'back\n')
    await until(() => events.at(-1).type === 'restored', 'restored')

    // Renames are deliberate: the old name isn't reported missing.
    const before = events.length
    const renamed = svc.rename({ from: file, to: path.join(dir, 'renamed.md') })
    assert.equal(renamed.path, path.join(dir, 'renamed.md'))
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(events.slice(before).filter((e) => e.type === 'missing').length, 0)
  } finally {
    svc.closeAll()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('new files never overwrite: "Untitled doc.md", then "Untitled doc 2.md"; renames refuse to clobber', async () => {
  const dir = tmp()
  const svc = createCardFileService({})
  try {
    const a = await svc.createFile({ dir, stem: 'Untitled doc', ext: 'md', text: '# A\n' })
    const b = await svc.createFile({ dir, stem: 'Untitled doc', ext: 'md', text: '# B\n' })
    assert.equal(path.basename(a.path), 'Untitled doc.md')
    assert.equal(path.basename(b.path), 'Untitled doc 2.md')
    assert.equal(fs.readFileSync(a.path, 'utf8'), '# A\n')
    const sheet = await svc.createFile({ dir, stem: 'Budget', ext: 'xlsx', kind: 'sheet' })
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(sheet.path)
    assert.equal(wb.worksheets[0].name, 'Sheet1', 'a new sheet is a real, empty workbook')
    assert.throws(() => svc.rename({ from: b.path, to: a.path }), /already exists/)
    // Changing only the case of a name works, also on a case-insensitive disk (where the new name "exists").
    const recased = svc.rename({ from: b.path, to: path.join(dir, 'UNTITLED DOC 2.md') })
    assert.ok(fs.readdirSync(dir).includes('UNTITLED DOC 2.md'))
    assert.equal(fs.readFileSync(recased.path, 'utf8'), '# B\n')
    // Traversal stems and empty paths are rejected/sanitized.
    const safeDot = await svc.createFile({ dir, stem: '..', ext: '', text: 'ok' })
    assert.equal(path.dirname(safeDot.path), path.resolve(dir))
    assert.equal(path.basename(safeDot.path), 'Untitled')
    assert.throws(() => svc.read({ path: '' }), /File path is required/)
    // Only files Codeboard made in .codeboard/files/ can be trashed.
    await assert.rejects(svc.trash({ path: a.path }), /\.codeboard\/files/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('trash moves only .codeboard/files/ documents (redirected for tests)', async () => {
  const repo = tmp()
  const trashDir = path.join(repo, 'trash')
  const svc = createCardFileService({ env: { CODEBOARD_TRASH_DIR: trashDir } })
  try {
    const f = await svc.createFile({ dir: path.join(repo, '.codeboard', 'files'), stem: 'Plan', ext: 'md', text: 'x' })
    await svc.trash({ path: f.path })
    assert.equal(fs.existsSync(f.path), false)
    assert.equal(fs.readdirSync(trashDir).length, 1)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('.gitignore: a plain ".codeboard" rule is narrowed so .codeboard/files/ is tracked', async () => {
  const repo = tmp()
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo })
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n.codeboard/\n')
    const r = await ensureFilesTracked(repo)
    assert.equal(r.ok, true)
    assert.match(r.note, /\.gitignore/)
    assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules\n/.codeboard/*\n!/.codeboard/files/\n')
    const check = (rel) => {
      try {
        execFileSync('git', ['check-ignore', '-q', '--no-index', rel], { cwd: repo })
        return true
      } catch {
        return false
      }
    }
    assert.equal(check('.codeboard/files/Plan.md'), false, 'documents are tracked')
    assert.equal(check('.codeboard/board.json'), true, 'the rest of .codeboard stays ignored')
    assert.deepEqual(await ensureFilesTracked(repo), { ok: true, note: '' }, 'second run changes nothing')

    // A rule elsewhere that still ignores the folder is reported instead of silently edited.
    fs.writeFileSync(path.join(repo, '.gitignore'), '**/files/\n')
    const blocked = await ensureFilesTracked(repo)
    assert.equal(blocked.ok, false)
    assert.match(blocked.note, /won't be committed/)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('sheets: CSV round-trips; saving an .xlsx changes only edited cells, keeping dates, links and formulas', async () => {
  const dir = tmp()
  try {
    assert.deepEqual(parseCsv('\uFEFFa,"b, c"\n1,"say ""hi"""\n'), [['a', 'b, c'], ['1', 'say "hi"']])
    const csv = path.join(dir, 'export.csv')
    fs.writeFileSync(csv, 'name,amount\nrent,1200\n')
    const data = await readSheet(csv)
    assert.deepEqual(data.sheets[0].rows[1], [{ v: 'rent' }, { v: 1200 }])
    data.sheets[0].rows[1][1] = { v: 1300 }
    assert.equal((await sheetBytes(csv, data)).toString('utf8'), 'name,amount\nrent,1300\n')

    const xlsx = path.join(dir, 'budget.xlsx')
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Data')
    ws.getCell('A1').value = 'Name'
    ws.getCell('A1').font = { bold: true }
    ws.getCell('B1').value = new Date('2024-02-03')
    ws.getCell('C1').value = { text: 'link', hyperlink: 'https://example.com' }
    ws.getCell('A2').value = 2
    ws.getCell('A3').value = 3
    ws.getCell('A4').value = { formula: 'SUM(A2:A3)', result: 5 }
    await wb.xlsx.writeFile(xlsx)

    const sheet = await readSheet(xlsx)
    const rows = sheet.sheets[0].rows
    assert.deepEqual(rows[0][0], { v: 'Name', b: true })
    assert.deepEqual(rows[3][0], { v: 5, f: 'SUM(A2:A3)' })
    rows[1][0] = { v: 10 }
    rows[3][0] = { v: 13, f: 'SUM(A2:A3)' }
    fs.writeFileSync(xlsx, await sheetBytes(xlsx, sheet))

    const back = new ExcelJS.Workbook()
    await back.xlsx.readFile(xlsx)
    const w = back.getWorksheet('Data')
    assert.equal(w.getCell('A2').value, 10)
    assert.ok(w.getCell('B1').value instanceof Date, 'date cell untouched')
    assert.deepEqual(w.getCell('C1').value, { text: 'link', hyperlink: 'https://example.com' }, 'hyperlink untouched')
    assert.deepEqual(w.getCell('A4').value, { formula: 'SUM(A2:A3)', result: 13 }, 'formula kept, cached result refreshed')
    assert.equal(w.getCell('A1').font.bold, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('file_read text: plain text, xlsx rows, pptx slide text, docx paragraphs, PDF pages, paging, and binaries refused', async () => {
  const dir = tmp()
  try {
    const md = path.join(dir, 'a.md')
    fs.writeFileSync(md, 'x'.repeat(50))
    const page = await readFileText(md, { offset: 10, limit: 15 })
    assert.deepEqual([page.offset, page.text.length, page.total, page.hasMore], [10, 15, 50, true])

    const xlsx = path.join(dir, 'b.xlsx')
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('Q1').addRows([
      ['item', 'cost'],
      ['rent', 1200],
    ])
    await wb.xlsx.writeFile(xlsx)
    assert.equal((await readFileText(xlsx)).text, '## Sheet: Q1\n1\titem\tcost\n2\trent\t1200')

    const slide = (t) =>
      `<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t xml:space="preserve">${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    const pz = new JSZip()
    pz.file('ppt/slides/slide2.xml', slide('Second &amp; last'))
    pz.file('ppt/slides/slide1.xml', slide('Title slide'))
    const pptx = path.join(dir, 'c.pptx')
    fs.writeFileSync(pptx, await pz.generateAsync({ type: 'nodebuffer' }))
    assert.equal((await readFileText(pptx)).text, '## Slide 1\nTitle slide\n\n## Slide 2\nSecond & last')

    const dz = new JSZip()
    dz.file(
      '[Content_Types].xml',
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    )
    dz.file(
      '_rels/.rels',
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    )
    dz.file(
      'word/document.xml',
      '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Contract terms</w:t></w:r></w:p><w:p><w:r><w:t>Paid monthly.</w:t></w:r></w:p></w:body></w:document>',
    )
    const docx = path.join(dir, 'd.docx')
    fs.writeFileSync(docx, await dz.generateAsync({ type: 'nodebuffer' }))
    assert.equal((await readFileText(docx)).text, 'Contract terms\n\nPaid monthly.')

    const pdf = path.join(dir, 'f.pdf')
    fs.writeFileSync(pdf, tinyPdf('Hello PDF'))
    assert.equal((await readFileText(pdf)).text, '## Page 1\nHello PDF')

    const bin = path.join(dir, 'e.bin')
    fs.writeFileSync(bin, Buffer.from([1, 0, 2, 0]))
    await assert.rejects(readFileText(bin), /binary/)
    await assert.rejects(readFileText(path.join(dir, 'nope.md')), /not found/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
