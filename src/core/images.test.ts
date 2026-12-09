// Images: dragging images out of a reply (one image → an image card on the same file; text with images → one
// Markdown doc whose links resolve), the image card's own annotation layer (marks survive moving and resizing the
// card, flatten at the picture's natural size), and how agents are pointed at an image with marks.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCardFromChatDrop } from './board.ts'
import { cardKindForFile } from './cards.ts'
import { FILES_DIR, cardAbsPath } from './files.ts'
import {
  ASSETS_DIR,
  addAnnotation,
  annotationsOf,
  classifyImageSrc,
  docImageTarget,
  flattenShapes,
  fromImageSpace,
  hasVisibleAnnotations,
  linkTarget,
  markdownImages,
  projectRelative,
  relativeLink,
  removeAnnotations,
  replaceImageWithFlattened,
  setAnnotationsHidden,
  soleImage,
  toImageSpace,
} from './images.ts'
import type { ResolvedImage } from './images.ts'
import type { DrawingShape } from './model.ts'
import { cardOf, emptyBoard } from './model.ts'
import { formatUserTurnMessage } from './prompts.ts'

test('markdown images: found in order, a lone image is recognised, and sources are classified', () => {
  const md = 'Intro\n\n![Login screen](screens/login.png "Before")\n\nText <img src="shot 2.png" alt="Second"> end'
  const imgs = markdownImages(md)
  assert.deepEqual(
    imgs.map((i) => [i.alt, i.src, i.title]),
    [
      ['Login screen', 'screens/login.png', 'Before'],
      ['Second', 'shot 2.png', undefined],
    ],
  )
  assert.equal(soleImage('  ![a](x.png)\n')?.src, 'x.png')
  assert.equal(soleImage('<p>![a](x.png)</p>')?.src, 'x.png')
  assert.equal(soleImage('![a](x.png) and words'), undefined)
  assert.equal(soleImage('![a](x.png)\n![b](y.png)'), undefined)
  assert.equal(markdownImages('![spaced](<my shot.png>)')[0].src, 'my shot.png')

  assert.deepEqual(classifyImageSrc('https://example.com/a.png'), { kind: 'remote', url: 'https://example.com/a.png' })
  assert.equal(classifyImageSrc('data:image/png;base64,AAAA').kind, 'data')
  assert.deepEqual(classifyImageSrc('shot.png'), { kind: 'name', name: 'shot.png' })
  assert.deepEqual(classifyImageSrc('./screens/login%20page.png'), { kind: 'path', path: 'screens/login page.png' })
  assert.deepEqual(classifyImageSrc('file:///Users/me/Desktop/a.png'), { kind: 'path', path: '/Users/me/Desktop/a.png' })
})

test('relative links from a doc to an image resolve back to the image, spaces included', () => {
  assert.equal(relativeLink(FILES_DIR, `${ASSETS_DIR}/shot.png`), '../assets/shot.png')
  assert.equal(relativeLink(FILES_DIR, 'screens/login page.png'), '../../screens/login%20page.png')
  assert.equal(relativeLink(FILES_DIR, `${ASSETS_DIR}/shot (1).png`), '../assets/shot%20%281%29.png')
  assert.equal(relativeLink(FILES_DIR, `${FILES_DIR}/pic.png`), 'pic.png')
  for (const target of [`${ASSETS_DIR}/shot.png`, 'screens/login page.png', `${ASSETS_DIR}/shot (1).png`, `${FILES_DIR}/pic.png`]) {
    assert.equal(linkTarget(FILES_DIR, relativeLink(FILES_DIR, target)), target)
  }
  assert.equal(linkTarget(FILES_DIR, '../../../outside.png'), undefined, 'links that leave the project resolve to nothing')
  assert.equal(projectRelative('/repo', '/repo/screens/a.png'), 'screens/a.png')
  assert.equal(projectRelative('/repo', '/elsewhere/a.png'), undefined)
  // A doc shows the picture its link points at, relative to the doc's own file.
  const doc = `/repo/${FILES_DIR}/notes.md`
  assert.equal(docImageTarget('/repo', doc, '../../screens/login%20page.png'), 'screens/login page.png')
  assert.equal(docImageTarget('/repo', doc, '../assets/shot.png'), `${ASSETS_DIR}/shot.png`)
  assert.equal(docImageTarget('/repo', doc, 'pic.png'), `${FILES_DIR}/pic.png`)
  assert.equal(docImageTarget('/repo', '/repo/README.md', 'docs/a.png'), 'docs/a.png', 'a doc at the project root')
  assert.equal(docImageTarget('/repo', doc, '/repo/screens/a.png'), 'screens/a.png')
  assert.equal(docImageTarget('/repo', doc, 'https://example.com/a.png'), undefined)
  assert.equal(docImageTarget('/repo', doc, 'board-asset://p/a.png'), undefined)
  assert.equal(docImageTarget('/repo', doc, '../../../outside.png'), undefined)
  assert.equal(docImageTarget('/repo', doc, ''), undefined)
  assert.equal(docImageTarget('/repo', doc, '   '), undefined)
  assert.equal(cardKindForFile('/x/photo.JPG'), 'image')
  assert.equal(cardKindForFile('/x/icon.svg'), 'code', 'SVG still opens as code')
})

test('chat drop: one image → an image card on the same file; text + images → one Markdown doc with working links', () => {
  const resolved = new Map<string, ResolvedImage>([
    ['screens/login.png', { file: 'screens/login.png' }],
    ['/tmp/outside.png', { file: `${ASSETS_DIR}/outside.png` }],
    ['https://example.com/remote.png', { url: 'https://example.com/remote.png' }],
  ])
  let b = emptyBoard('p')

  // An image block on its own.
  const one = createCardFromChatDrop(b, '![Login screen](screens/login.png)', { x: 10, y: 20 }, 1, resolved)
  assert.equal(one.kind, 'image')
  const img = cardOf(one.board, one.id)!
  assert.equal(img.title, 'Login screen')
  assert.deepEqual(img.props, { file: 'screens/login.png' }, 'uses the same file, no copy')
  assert.equal(cardAbsPath(img, '/repo'), '/repo/screens/login.png')
  b = one.board

  // A remote image stays a URL (never downloaded again).
  const remote = createCardFromChatDrop(b, '![](https://example.com/remote.png)', { x: 0, y: 0 }, 1, resolved)
  assert.equal(remote.kind, 'image')
  assert.equal(cardOf(remote.board, remote.id)!.asset, 'https://example.com/remote.png')
  assert.equal(cardOf(remote.board, remote.id)!.title, 'remote')

  // Text and images together → one doc; each image link points at its file relative to .codeboard/files/.
  const md = '## Login screen\n\n![Login screen](screens/login.png)\n\nThe button overlaps the footer.\n\n![Copy](/tmp/outside.png)'
  const mixed = createCardFromChatDrop(b, md, { x: 0, y: 0 }, 1, resolved)
  assert.equal(mixed.kind, 'doc')
  const doc = cardOf(mixed.board, mixed.id)!
  assert.equal(mixed.board.cards.length, b.cards.length + 1, 'one card for the whole selection')
  assert.equal(doc.title, 'Login screen')
  const links = markdownImages(doc.body).map((i) => i.src)
  assert.deepEqual(links, ['../../screens/login.png', '../assets/outside.png'])
  assert.deepEqual(
    links.map((l) => linkTarget(FILES_DIR, l)),
    ['screens/login.png', `${ASSETS_DIR}/outside.png`],
    'the links resolve from where the doc is saved',
  )
  assert.match(doc.body, /The button overlaps the footer\./)

  // Without resolved images (no project folder), a drop is a doc of the text as before, links unchanged.
  const plain = createCardFromChatDrop(b, md, { x: 0, y: 0 }, 1)
  assert.equal(plain.kind, 'doc')
  assert.deepEqual(markdownImages(cardOf(plain.board, plain.id)!.body).map((i) => i.src), ['screens/login.png', '/tmp/outside.png'])
})

test('annotations: stored in image space, they follow the card when it moves and resizes', () => {
  // The picture is drawn at (100,200) 400×250 on the board; a circle around its centre quarter, 4px stroke.
  const before = { x: 100, y: 200, w: 400, h: 250 }
  const drawn = { kind: 'ellipse' as const, x: 200, y: 262.5, w: 200, h: 125, color: '#ff0000', strokeWidth: 4 }
  const stored = toImageSpace(drawn, before)
  assert.deepEqual({ x: stored.x, y: stored.y, w: stored.w, h: stored.h, sw: stored.strokeWidth }, { x: 0.25, y: 0.25, w: 0.5, h: 0.5, sw: 0.01 })

  // The card is dragged elsewhere and made twice as big: the circle is still around the centre quarter.
  const after = { x: -300, y: 40, w: 800, h: 500 }
  const shown = fromImageSpace(stored, after)
  assert.deepEqual({ x: shown.x, y: shown.y, w: shown.w, h: shown.h, sw: shown.strokeWidth }, { x: -100, y: 165, w: 400, h: 250, sw: 8 })

  // Freehand points and text sizes map the same way, and round-trip.
  const pen = { kind: 'freehand' as const, x: 100, y: 200, points: [{ x: 100, y: 200 }, { x: 500, y: 450 }], color: '#000', strokeWidth: 2 }
  const penStored = toImageSpace(pen, before)
  assert.deepEqual(penStored.points, [{ x: 0, y: 0 }, { x: 1, y: 1 }])
  assert.deepEqual(fromImageSpace(penStored, after).points, [{ x: -300, y: 40 }, { x: 500, y: 540 }])
  const note = toImageSpace({ kind: 'text' as const, x: 300, y: 325, text: 'here', fontSize: 28, color: '#000', strokeWidth: 2 }, before)
  assert.equal(note.fontSize, 0.07)
  assert.equal(fromImageSpace(note, after).fontSize, 56)
})

test('annotation layer on the card: add, hide, remove, flatten at natural size, and replace with the flattened file', () => {
  let b = emptyBoard('p')
  const drop = createCardFromChatDrop(b, '![Shot](a.png)', { x: 0, y: 0 }, 1, new Map([['a.png', { file: `${ASSETS_DIR}/a.png` }]]))
  b = drop.board
  const id = drop.id
  const circle: DrawingShape = { id: 'd1', kind: 'ellipse', x: 0.25, y: 0.25, w: 0.5, h: 0.5, color: '#e5484d', strokeWidth: 0.01, createdAt: 1 }
  b = addAnnotation(b, id, circle, 2)
  assert.equal(annotationsOf(cardOf(b, id)).length, 1)
  assert.equal(hasVisibleAnnotations(cardOf(b, id)), true)
  b = setAnnotationsHidden(b, id, true, 3)
  assert.equal(hasVisibleAnnotations(cardOf(b, id)), false, 'hidden marks are not sent')
  b = addAnnotation(b, id, { ...circle, id: 'd2' }, 4)
  assert.equal(hasVisibleAnnotations(cardOf(b, id)), true, 'drawing again shows the marks')

  // Flattening a 1600×1000 picture: the marks in its pixels.
  const px = flattenShapes(cardOf(b, id), 1600, 1000)[0]
  assert.deepEqual({ x: px.x, y: px.y, w: px.w, h: px.h, sw: px.strokeWidth }, { x: 400, y: 250, w: 800, h: 500, sw: 16 })

  b = removeAnnotations(b, id, ['d2'], 5)
  assert.deepEqual(annotationsOf(cardOf(b, id)).map((a) => a.id), ['d1'])
  const flattened = replaceImageWithFlattened(b, id, `${ASSETS_DIR}/a-marked.png`, 6)
  assert.deepEqual(cardOf(flattened, id)!.props, { file: `${ASSETS_DIR}/a-marked.png` }, 'the card shows the flattened file, marks cleared')
  assert.deepEqual(cardOf(b, id)!.props?.file, `${ASSETS_DIR}/a.png`, 'the original file is untouched')
})

test('an image with marks is sent as the marked copy plus the original', () => {
  const msg = formatUserTurnMessage({
    message: 'fix what I circled',
    refs: [
      { kind: 'card', id: 'm1', title: 'Login screen', cardKind: 'image', absPath: '/repo/screens/login.png', file: true, markedPath: '/repo/.codeboard/assets/login-marked.png' },
    ],
  })
  assert.match(msg, /<context kind="image" id="m1">/)
  assert.match(msg, /markedPath: \/repo\/\.codeboard\/assets\/login-marked\.png/)
  assert.match(msg, /path: \/repo\/screens\/login\.png/)
  assert.doesNotMatch(msg, /file_read/, 'images are not pointed at file_read')
})
