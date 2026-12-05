import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyPromptIntent,
  computeBoardGraph,
  findInlineLinks,
  formatCanvasLink,
  isEmptyElement,
  mutateSelectionLink,
  normalizeBoard,
  parseCanvasHref,
  relatedHighlights,
  relationshipColor,
  removeElementLinksFromBody,
  removeQuestionFromBody,
} from './canvas-model.ts'
import type { CanvasElement } from './canvas-model.ts'
import { isHtmlBody, markdownToCanvasHtml, parseVideoUrl } from './html-codec.ts'
import { createToddlerStageBoard } from './seed-toddler.ts'
import { extractBoardAction, extractEditedBody } from './canvas-ai.ts'

test('parses and formats element links, question highlights, and combined anchors', () => {
  const elOnly = parseCanvasHref('el:your-new-pacifier', 'part of')
  assert.deepEqual(elOnly, {
    kind: 'element',
    targetId: 'your-new-pacifier',
    relationship: 'part of',
    qaIds: [],
  })

  const qaOnly = parseCanvasHref('qa:qa-123,qa-456')
  assert.deepEqual(qaOnly, {
    kind: 'question',
    qaIds: ['qa-123', 'qa-456'],
  })

  const both = parseCanvasHref('el:your-new-pacifier?qa=qa-123', 'part of')
  assert.deepEqual(both, {
    kind: 'both',
    targetId: 'your-new-pacifier',
    relationship: 'part of',
    qaIds: ['qa-123'],
  })

  assert.equal(
    formatCanvasLink('Your new pacifier', {
      targetId: 'your-new-pacifier',
      relationship: 'part of',
      qaIds: ['qa-123'],
    }),
    '[Your new pacifier](el:your-new-pacifier?qa=qa-123 "part of")',
  )
})

test('derives composite Toddler Event tag from part-of and is-a links', () => {
  const elements: CanvasElement[] = [
    {
      id: 'toddler-chart',
      title: 'Toddler Chart',
      body: '| 4-6 mo | [Your new pacifier](el:pacifier "part of") |',
      x: 0,
      y: 0,
      width: 500,
      updatedAt: 1,
    },
    {
      id: 'events',
      title: 'Events',
      body: '- [Your new pacifier](el:pacifier "is a")',
      x: 600,
      y: 0,
      width: 300,
      updatedAt: 1,
    },
    {
      id: 'pacifier',
      title: 'Your new pacifier',
      body: 'Choose one of four pacifiers.',
      x: 1000,
      y: 0,
      width: 320,
      updatedAt: 1,
    },
  ]

  const graph = computeBoardGraph(elements)
  const pac = graph.get('pacifier')!
  assert.deepEqual(pac.derivedTags, ['Toddler Event'])
  assert.equal(pac.incoming.length, 2)
  assert.deepEqual(
    pac.incoming.map((r) => `${r.relationship}:${r.fromId}`),
    ['part of:toddler-chart', 'is a:events'],
  )
})

test('selection mutations wrap table cells cleanly and merge element links with AI questions', () => {
  const table = [
    '| Age | Event | Detail |',
    '| --- | --- | --- |',
    '| 0 mo | Birth | First morning |',
    '| 4-6 mo | New pacifier | Pick duck or cherry |',
  ].join('\n')

  // Link plain text in a table cell
  const linked = mutateSelectionLink(
    table,
    { mode: 'rendered', text: 'New pacifier', prefix: '4-6 mo', suffix: 'Pick duck' },
    { targetId: 'pacifier', relationship: 'part of' },
  )
  assert.equal(linked.matched, true)
  assert.match(linked.body, /\| 4-6 mo \| \[New pacifier\]\(el:pacifier "part of"\) \| Pick duck/)

  // Add an AI question onto that existing element link
  const links = findInlineLinks(linked.body)
  assert.equal(links.length, 1)
  const combined = mutateSelectionLink(
    linked.body,
    { mode: 'anchor', anchorIndex: links[0].index, text: 'New pacifier' },
    { addQaId: 'qa-1' },
  )
  assert.equal(combined.matched, true)
  assert.match(combined.body, /\[New pacifier\]\(el:pacifier\?qa=qa-1 "part of"\)/)

  // Removing the Q&A keeps the blue element link intact
  const qRemoved = removeQuestionFromBody(combined.body, 'qa-1')
  assert.match(qRemoved, /\[New pacifier\]\(el:pacifier "part of"\)/)

  // Deleting the target element removes the element link while keeping any Q&A highlight
  const elDeleted = removeElementLinksFromBody(combined.body, 'pacifier')
  assert.match(elDeleted, /\[New pacifier\]\(qa:qa-1\)/)
})

test('seeded Toddler Stage board has valid internal links, Q&A threads, and derived Toddler Event tags', () => {
  const board = createToddlerStageBoard('/tmp/life')
  const ids = new Set(board.elements.map((e) => e.id))
  assert.ok(ids.has('toddler-stage'))
  assert.ok(ids.has('event'))
  assert.ok(ids.has('your-new-pacifier'))
  assert.ok(ids.has('the-monster-at-night'))

  for (const el of board.elements) {
    for (const link of findInlineLinks(el.body)) {
      if (link.parsed.targetId) {
        assert.ok(
          ids.has(link.parsed.targetId),
          `Broken link "${link.label}" -> ${link.parsed.targetId} inside ${el.id}`,
        )
      }
      for (const qaId of link.parsed.qaIds) {
        assert.ok(board.questions[qaId], `Missing Q&A ${qaId} referenced in ${el.id}`)
      }
    }
  }

  const graph = computeBoardGraph(board.elements)
  assert.deepEqual(graph.get('your-new-pacifier')?.derivedTags, ['Toddler Event'])
  assert.deepEqual(graph.get('choose-a-blankie')?.derivedTags, ['Toddler Event'])
  assert.deepEqual(graph.get('the-monster-at-night')?.derivedTags, ['Toddler Event'])
})

test('extractEditedBody unwraps marker delimiters cleanly', () => {
  const raw = 'Sure, here is the updated note:\n<<<UPDATED_ELEMENT>>>\n# Updated\n\n- Line 1\n<<<END_ELEMENT>>>\n'
  assert.equal(extractEditedBody(raw), '# Updated\n\n- Line 1')
})

test('HTML bodies support inline table-cell linking, Q&A merging, and unlinking', () => {
  const html = [
    '<table><thead><tr><th><p>Age</p></th><th><p>Event</p></th></tr></thead>',
    '<tbody><tr><td><p>4-6 mo</p></td><td><p>New pacifier</p></td></tr></tbody></table>',
  ].join('')

  assert.equal(isHtmlBody(html), true)

  const linked = mutateSelectionLink(
    html,
    { mode: 'rendered', text: 'New pacifier', prefix: '4-6 mo', suffix: '' },
    { targetId: 'pacifier', relationship: 'part of' },
  )
  assert.equal(linked.matched, true)
  const links = findInlineLinks(linked.body)
  assert.equal(links.length, 1)
  assert.equal(links[0].format, 'html')
  assert.equal(links[0].parsed.targetId, 'pacifier')
  assert.equal(links[0].parsed.relationship, 'part of')

  const combined = mutateSelectionLink(
    linked.body,
    { mode: 'anchor', anchorIndex: 0, text: 'New pacifier' },
    { addQaId: 'qa-99' },
  )
  assert.equal(combined.matched, true)
  const both = findInlineLinks(combined.body)
  assert.equal(both[0].parsed.kind, 'both')
  assert.deepEqual(both[0].parsed.qaIds, ['qa-99'])

  const qRemoved = removeQuestionFromBody(combined.body, 'qa-99')
  assert.equal(findInlineLinks(qRemoved)[0].parsed.kind, 'element')

  const elRemoved = removeElementLinksFromBody(combined.body, 'pacifier')
  assert.equal(findInlineLinks(elRemoved)[0].parsed.kind, 'question')
  assert.deepEqual(findInlineLinks(elRemoved)[0].parsed.qaIds, ['qa-99'])
})

test('archived elements are excluded from active board derived tags and normalizeBoard upgrades Markdown to HTML', () => {
  const elements: CanvasElement[] = [
    {
      id: 'stage',
      title: 'Toddler Stage',
      body: '<p><a data-canvas-link="true" href="el:ev1" data-target-id="ev1" data-rel="part of">Ev1</a></p>',
      x: 0,
      y: 0,
      width: 400,
      updatedAt: 1,
    },
    {
      id: 'events',
      title: 'Events',
      archived: true,
      body: '<p><a data-canvas-link="true" href="el:ev1" data-target-id="ev1" data-rel="is a">Ev1</a></p>',
      x: 400,
      y: 0,
      width: 300,
      updatedAt: 1,
    },
    {
      id: 'ev1',
      title: 'Ev1',
      body: 'Plain markdown line',
      x: 800,
      y: 0,
      width: 300,
      updatedAt: 1,
    },
  ]

  const graph = computeBoardGraph(elements)
  assert.deepEqual(graph.get('ev1')?.derivedTags, ['Toddler'])

  const normalized = normalizeBoard({
    version: 1,
    id: 'b1',
    name: 'B1',
    elements,
    questions: {},
    createdAt: 1,
    updatedAt: 1,
  })
  assert.equal(isHtmlBody(normalized.elements[2].body), true)
  assert.match(normalized.elements[2].body, /<p>Plain markdown line<\/p>/)
})

test('markdownToCanvasHtml converts tables, charts, videos, and parseVideoUrl recognizes embeds', () => {
  const html = markdownToCanvasHtml('```bar\nA | 5\nB | 9\n```\n\n![Demo](clip.mp4)')
  assert.match(html, /data-type="canvas-viz"/)
  assert.match(html, /data-type="canvas-video"/)

  const yt = parseVideoUrl('https://youtu.be/dQw4w9WgXcQ')
  assert.equal(yt?.kind, 'embed')
  assert.match(yt?.src || '', /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/)
})

test('extractBoardAction parses structured board action payloads', () => {
  const raw = [
    'Here you go:',
    '<<<BOARD_ACTION>>>',
    JSON.stringify({
      summary: 'Listed 2 events',
      title: 'Events',
      kind: 'concept',
      body: '<ul><li><p><a data-canvas-link="true" href="el:a" data-target-id="a" data-rel="is a">A</a></p></li></ul>',
      createElements: [{ title: 'Extra', body: 'Hello' }],
    }),
    '<<<END_BOARD_ACTION>>>',
  ].join('\n')
  const parsed = extractBoardAction(raw)
  assert.equal(parsed.summary, 'Listed 2 events')
  assert.equal(parsed.title, 'Events')
  assert.equal(parsed.createElements?.length, 1)
  assert.match(parsed.createElements![0].body, /<p>Hello<\/p>/)
})

test('classifyPromptIntent routes questions to answers and commands to edits', () => {
  const questions = [
    'What does this card describe?',
    'why is the toddler stage split this way',
    'Can you explain how the auth flow works?',
    'explain this',
    'How many events are there?',
    'Is this up to date?',
    'tell me more about pacifiers',
    'the timeline is from the WHO guidelines?',
  ]
  const edits = [
    'give me a list of all of the events',
    'Add a table of milestones',
    'Can you add a timeline?',
    'can we add a column for age',
    'make this shorter',
    'Why is this wrong? Fix it.',
    'please rewrite the intro',
    'what if we add a live weather widget',
    'link the related events and tag them',
    'A bar chart of sleep hours per month',
    '',
  ]
  for (const q of questions) assert.equal(classifyPromptIntent(q), 'question', q)
  for (const e of edits) assert.equal(classifyPromptIntent(e), 'edit', e)
})

test('isEmptyElement ignores whitespace-only bodies but keeps media, tables and widgets', () => {
  assert.equal(isEmptyElement({ body: '' }), true)
  assert.equal(isEmptyElement({ body: '<p></p>' }), true)
  assert.equal(isEmptyElement({ body: '<p>  </p><p><br></p>' }), true)
  assert.equal(isEmptyElement({ body: '<p>hi</p>' }), false)
  assert.equal(isEmptyElement({ body: '<p><img src="board-asset://x.png"></p>' }), false)
  assert.equal(isEmptyElement({ body: '<table><tbody><tr><td><p></p></td></tr></tbody></table>' }), false)
  assert.equal(isEmptyElement({ body: '<div data-type="live-widget" data-code=""></div>' }), false)
})

test('relatedHighlights color-codes cards linked to and from the selected card', () => {
  const link = (id: string, rel: string) =>
    `<a data-canvas-link="true" href="el:${id}" data-target-id="${id}" data-rel="${rel}">${id}</a>`
  const els = [
    { id: 'stage', title: 'Stage', body: `<p>${link('pacifier', 'part of')} ${link('blankie', 'uses')}</p>`, x: 0, y: 0, width: 300, updatedAt: 1 },
    { id: 'pacifier', title: 'Pacifier', body: '<p>x</p>', x: 0, y: 0, width: 300, updatedAt: 1 },
    { id: 'blankie', title: 'Blankie', body: '<p>x</p>', x: 0, y: 0, width: 300, updatedAt: 1 },
    { id: 'events', title: 'Events', body: `<p>${link('stage', 'is a')}</p>`, x: 0, y: 0, width: 300, updatedAt: 1 },
    { id: 'lonely', title: 'Lonely', body: '<p>x</p>', x: 0, y: 0, width: 300, updatedAt: 1 },
  ] as CanvasElement[]
  const hl = relatedHighlights(computeBoardGraph(els), 'stage')
  assert.deepEqual([...hl.keys()].sort(), ['blankie', 'events', 'pacifier'])
  assert.equal(hl.get('pacifier')![0].direction, 'out')
  assert.equal(hl.get('pacifier')![0].relationship, 'part of')
  assert.equal(hl.get('events')![0].direction, 'in')
  assert.notEqual(hl.get('pacifier')![0].color, hl.get('blankie')![0].color)
  assert.equal(relationshipColor('Part Of'), relationshipColor('part of'))
  assert.equal(relatedHighlights(computeBoardGraph(els), undefined).size, 0)
})
