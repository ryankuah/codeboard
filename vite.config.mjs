// SuperDoc turns screen distances (clicks, DOM rects) into document positions by dividing by its own zoom. Cards
// on the board are CSS-scaled by the board's zoom as well, which SuperDoc doesn't know about, so at any board zoom
// other than 100% the caret lands away from the click and selections are drawn off. Divide by both: every place
// that measures uses the zoom times the board scale (the host's drawn width over its layout width); the places that
// render (painter, CSS transforms) keep SuperDoc's own zoom. The build fails if a SuperDoc upgrade changes this code.
const BOARD_SCALE = `function __cbBoardScale(el) {
	if (!el || !el.offsetWidth) return 1;
	const s = el.getBoundingClientRect().width / el.offsetWidth;
	return Number.isFinite(s) && s > 0 ? s : 1;
}
`
const MEASURE_ZOOM = '((this.#layoutOptions.zoom ?? 1) * __cbBoardScale(this.#visibleHost))'
// Methods that read the zoom to draw rather than to measure.
const RENDER_METHODS = new Set(['#applyZoom', '#ensurePainter', 'setZoom'])

function replaceExactly(code, find, replace, count) {
  const parts = code.split(find)
  if (parts.length - 1 !== count) throw new Error(`superdoc board-zoom patch: expected ${count} of ${JSON.stringify(find)}, found ${parts.length - 1}`)
  return parts.join(replace)
}

function enclosingMethod(code, index) {
  const re = /\n\t(#?[\w$]+)\([^)\n]*\)\s*\{/g
  let name = '?'
  for (let m; (m = re.exec(code)) && m.index < index; ) name = m[1]
  return name
}

function replaceMeasuring(code, find, replace, count) {
  let out = ''
  let last = 0
  let n = 0
  for (let i = code.indexOf(find); i !== -1; i = code.indexOf(find, i + find.length)) {
    if (RENDER_METHODS.has(enclosingMethod(code, i))) continue
    out += code.slice(last, i) + replace
    last = i + find.length
    n++
  }
  if (n !== count) throw new Error(`superdoc board-zoom patch: expected ${count} measuring uses of ${JSON.stringify(find)}, found ${n}`)
  return out + code.slice(last)
}

function superdocBoardZoom() {
  return {
    name: 'codeboard-superdoc-board-zoom',
    enforce: 'pre',
    transform(code, id) {
      if (!/superdoc[\\/]dist[\\/]chunks[\\/]src-[\w-]+\.es\.js$/.test(id) || !code.includes('function normalizeClientPoint(')) return null
      let out = code
      out = replaceExactly(out, 'const baseX = (clientX - rect.left + scrollLeft) / options.zoom;', 'const baseX = (clientX - rect.left + scrollLeft * __cbBoardScale(options.visibleHost)) / options.zoom;', 1)
      out = replaceExactly(out, 'const baseY = (clientY - rect.top + scrollTop) / options.zoom;', 'const baseY = (clientY - rect.top + scrollTop * __cbBoardScale(options.visibleHost)) / options.zoom;', 1)
      out = replaceExactly(out, 'x: (layoutX + pageOffsetX) * options.zoom + rect.left - scrollLeft,', 'x: (layoutX + pageOffsetX) * options.zoom + rect.left - scrollLeft * __cbBoardScale(options.visibleHost),', 1)
      out = replaceExactly(out, 'y: (layoutY + pageOffsetY) * options.zoom + rect.top - scrollTop', 'y: (layoutY + pageOffsetY) * options.zoom + rect.top - scrollTop * __cbBoardScale(options.visibleHost)', 1)
      out = replaceMeasuring(out, 'zoom: this.#layoutOptions.zoom ?? 1', `zoom: ${MEASURE_ZOOM}`, 11)
      out = replaceMeasuring(out, 'const zoom = this.#layoutOptions.zoom ?? 1;', `const zoom = ${MEASURE_ZOOM};`, 4)
      out = replaceMeasuring(
        out,
        'const zoom = Number.isFinite(this.#layoutOptions.zoom) && this.#layoutOptions.zoom > 0 ? this.#layoutOptions.zoom : 1;',
        `const zoom = (Number.isFinite(this.#layoutOptions.zoom) && this.#layoutOptions.zoom > 0 ? this.#layoutOptions.zoom : 1) * __cbBoardScale(this.#visibleHost);`,
        1,
      )
      return { code: BOARD_SCALE + out, map: null }
    },
  }
}

export default { base: './', plugins: [superdocBoardZoom()] }
