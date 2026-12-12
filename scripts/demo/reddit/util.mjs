// Camera and layout helpers shared by the Reddit clips.

/** Ids of the cards on the board right now. */
export const cardIds = (page) => page.evaluate(() => [...document.querySelectorAll('.rf-card[data-frame-id]')].map((e) => e.getAttribute('data-frame-id')))

/** Wait for a card that isn't in `before`, and return its id. */
export async function newCard(page, before, timeout = 15_000) {
  await page.waitForFunction((ids) => [...document.querySelectorAll('.rf-card[data-frame-id]')].some((e) => !ids.includes(e.getAttribute('data-frame-id'))), [...before], { timeout })
  return page.evaluate((ids) => [...document.querySelectorAll('.rf-card[data-frame-id]')].map((e) => e.getAttribute('data-frame-id')).find((id) => !ids.includes(id)), [...before])
}

/**
 * Animate the camera so everything on screen that's a card (including attached subcard panels) fits, centred,
 * with room for the toolbar at the bottom. Works from on-screen boxes, so it includes panels the camera's own fit skips.
 */
export async function fitVisible(page, h, { pad = 40, bottom = 110, maxZoom = 1, duration = 1000 } = {}) {
  const fit = await page.evaluate(() => {
    const pane = document.querySelector('.react-flow__pane').getBoundingClientRect()
    const rs = [...document.querySelectorAll('.rf-card[data-frame-id]')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 40 && r.height > 40)
    return {
      pane: { x: pane.left, y: pane.top, w: pane.width, h: pane.height },
      b: { l: Math.min(...rs.map((r) => r.left)), t: Math.min(...rs.map((r) => r.top)), r: Math.max(...rs.map((r) => r.right)), btm: Math.max(...rs.map((r) => r.bottom)) },
    }
  })
  const vp = await h.cam.get()
  const bw = fit.b.r - fit.b.l
  const bh = fit.b.btm - fit.b.t
  const k = Math.min((fit.pane.w - pad * 2) / bw, (fit.pane.h - pad - bottom) / bh, maxZoom / vp.zoom)
  const zoom = vp.zoom * k
  const bx = (fit.b.l - fit.pane.x - vp.x) / vp.zoom
  const by = (fit.b.t - fit.pane.y - vp.y) / vp.zoom
  const x = (fit.pane.w - bw * k) / 2 - bx * zoom
  const y = pad + (fit.pane.h - pad - bottom - bh * k) / 2 - by * zoom
  await h.cam.set({ x, y, zoom }, duration)
  await h.wait(duration + 80)
}

/** Drag a card by its header so its top-left lands at a screen point. */
export async function moveCardTo(page, h, id, to, opts = {}) {
  const box = await h.boxOf(h.card(id))
  const grab = await h.grabPoint(id)
  await h.drag(grab, { x: grab.x + (to.x - box.x), y: grab.y + (to.y - box.y) }, { steps: 34, hold: 200, ...opts })
}
