// Scripted AI replies for the promo recording (scripts/demo/record.mjs).
// Loaded by tests/fake-agent.cjs through CODEBOARD_FAKE_SCRIPT; returns undefined for anything else.

const link = (id, rel, label) =>
  `<a data-canvas-link="true" href="el:${id}" data-target-id="${id}" data-rel="${rel}">${label}</a>`
const action = (payload) => ({ reply: `<<<BOARD_ACTION>>>\n${JSON.stringify(payload)}\n<<<END_BOARD_ACTION>>>` })
const viz = (kind, raw) => `<div data-type="canvas-viz" data-kind="${kind}" data-raw="${raw.replace(/\n/g, '&#10;')}"></div>`
const esc = (html) => html.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// The long first answer: reads like an agent's reply in a chat thread.
const CLAIM_FLOW = [
  '<h3>Tapping “I’ll take it”</h3>',
  '<p>It <strong>asks</strong>, it doesn’t grab. The tap sends a request to the owner and places a 24-hour hold, so nobody else can claim the item in the meantime.</p>',
  '<ol>',
  `<li><p>Claimer taps <strong>I’ll take it</strong>. The item shows <em>On hold</em>.</p></li>`,
  `<li><p>The owner gets the request through ${link('owner-approval', 'uses', 'Owner approval')}.</p></li>`,
  '<li><p>Approve shares the pickup details. Decline offers it to the next person in line.</p></li>',
  `<li><p>Both sides confirm the hand-off, which triggers ${link('notifications', 'leads to', 'Notifications')}.</p></li>`,
  '</ol>',
  '<h4>States</h4>',
  '<table><thead><tr><th><p>State</p></th><th><p>Who can act</p></th><th><p>Ends when</p></th></tr></thead><tbody>',
  '<tr><td><p>Available</p></td><td><p>Anyone</p></td><td><p>Someone taps</p></td></tr>',
  '<tr><td><p>On hold</p></td><td><p>Owner</p></td><td><p>Approve, decline or 24 h</p></td></tr>',
  '<tr><td><p>Promised</p></td><td><p>Both</p></td><td><p>Hand-off confirmed</p></td></tr>',
  '<tr><td><p>Given</p></td><td><p>—</p></td><td><p>—</p></td></tr>',
  '</tbody></table>',
  '<blockquote><p>Open question: can owners choose between several requests, or is it first come, first served?</p></blockquote>',
].join('')

// The branch: “24-hour hold” developed into its own card.
const HOLD = [
  '<p>A hold stops two neighbours racing for the same item, without making the owner answer instantly.</p>',
  '<table><thead><tr><th><p>After</p></th><th><p>What happens</p></th></tr></thead><tbody>',
  '<tr><td><p>0 h</p></td><td><p>Item shows <em>On hold</em>. Owner is asked.</p></td></tr>',
  '<tr><td><p>12 h</p></td><td><p>One gentle reminder to the owner.</p></td></tr>',
  '<tr><td><p>24 h</p></td><td><p>Hold expires. Next in line is offered it.</p></td></tr>',
  '</tbody></table>',
  `<p>Reminders go out through ${link('notifications', 'uses', 'Notifications')}.</p>`,
].join('')

const RADIUS_WIDGET = `<style>
.w{font:13px var(--font-sans);color:var(--foreground)}.row{display:flex;justify-content:space-between;align-items:baseline}
.big{font-size:26px;font-weight:700;color:var(--primary)}input{width:100%;accent-color:var(--primary);margin:10px 0 4px}
.muted{color:var(--muted-foreground);font-size:12px}</style>
<div class="w"><div class="row"><span>Pickup radius</span><span id="r">1.5 km</span></div>
<input id="s" type="range" min="0.5" max="5" step="0.5" value="1.5">
<div class="row"><span class="muted">Neighbours who see a new item</span><span class="big" id="n">340</span></div></div>
<script>const s=document.getElementById('s'),r=document.getElementById('r'),n=document.getElementById('n');
const f=()=>{const k=+s.value;r.textContent=k+' km';n.textContent=Math.round(150*k*k)};s.oninput=f;f();
let d=1;setInterval(()=>{let v=+s.value+0.5*d;if(v>=4||v<=1)d=-d;s.value=v;f()},900)</script>`

module.exports = function demoReply(message) {
  if (message.startsWith('MODE: CANVAS_QUESTION')) {
    const q = /User question:\n([\s\S]*)$/.exec(message)?.[1]?.trim() || ''
    if (/next person/i.test(q)) {
      return {
        reply: [
          '**First come, first served.** The waitlist is ordered by tap time:',
          '',
          '- Each person gets their own 24-hour hold when it’s their turn.',
          '- Owners can skip someone, but never reorder the list.',
          '- Nobody sees their place in line, so there’s no pressure.',
        ].join('\n'),
      }
    }
    return undefined
  }

  if (!message.startsWith('MODE: CANVAS_BOARD_ACTION')) return undefined
  const instruction = /User request:\n([\s\S]*?)\n\nReturn ONLY/.exec(message)?.[1]?.trim() || ''

  if (/card for "24-hour hold"/i.test(instruction)) {
    return action({ summary: 'Planned the hold timeline', title: '24-hour hold', body: HOLD })
  }

  if (/I.ll take it/i.test(instruction)) {
    return action({ summary: 'Wrote the claim flow, its states and an open question', title: 'Claim flow', width: 520, body: CLAIM_FLOW })
  }

  if (/screens|chart/i.test(instruction)) {
    return action({
      summary: 'Added 2 screens, 3 charts and a live widget',
      createElements: [
        {
          id: 'home-feed',
          title: 'Home feed',
          width: 300,
          body: `<p><img src="home-feed.svg" alt="Home feed mockup"></p><p>Newest first, within your pickup radius. One big <strong>I’ll take it</strong> per item.</p>`,
        },
        {
          id: 'claim-sheet',
          title: 'Claim sheet',
          width: 300,
          body: `<p><img src="claim-sheet.svg" alt="Claim sheet mockup"></p><p>Confirms the hold and shows the 24-hour countdown.</p>`,
        },
        {
          id: 'claims-per-week',
          title: 'Claims per week',
          kind: 'chart',
          width: 420,
          body: `<p>Pilot estimate for one neighbourhood (~3,000 homes).</p>${viz('bar', 'Week 1 | 18\nWeek 2 | 34\nWeek 3 | 52\nWeek 4 | 61\nWeek 5 | 77\nWeek 6 | 90')}`,
        },
        {
          id: 'launch-timeline',
          title: 'Launch timeline',
          kind: 'chart',
          width: 460,
          body: viz('timeline', 'Jan | Paper prototype |\nFeb | Claim flow beta | el:claim-flow\nMar | Notifications | el:notifications\nApr | Neighbourhood pilot |\nJun | City launch |'),
        },
        {
          id: 'claim-lifecycle',
          title: 'Claim lifecycle',
          kind: 'chart',
          width: 460,
          body: viz('flow', 'Available -> On hold : tap\nOn hold -> Promised : owner approves\nOn hold -> Available : 24 h or decline\nPromised -> Given : hand-off'),
        },
        {
          id: 'pickup-radius',
          title: 'Pickup radius',
          width: 340,
          body: `<div data-type="live-widget" data-title="Who sees a new item" data-height="120" data-code="${esc(RADIUS_WIDGET)}"></div>`,
        },
      ],
    })
  }
  return undefined
}
