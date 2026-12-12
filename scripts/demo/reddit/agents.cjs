// Scripted agent for the Reddit clips.
const { think, say, tool } = require('../agents/common.cjs')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const SOURCE = process.env.CODEBOARD_REDDIT_DIR || path.join(os.homedir(), 'Reddit')
const healthHtml = () => fs.readFileSync(path.join(SOURCE, '.codeboard', 'elements', 'el-12731b62', 'index.html'), 'utf8').replaceAll('4173', '4174')

const REPLY = [
  'For a small coffee shop site, you mostly want fast pages, easy edits and a simple way to sell beans. Here are the usual options:',
  '',
  '| Option | Best for | Learning curve | Shop / checkout |',
  '| --- | --- | --- | --- |',
  '| **HTML + CSS** | A one-page menu and hours | Easiest | Embed a Stripe link |',
  '| **Astro** | Fast content sites with a blog | Easy | Add Shopify Buy Button |',
  '| **Next.js** | Accounts, subscriptions, a real app | Medium | Stripe, full control |',
  '| **Shopify** | Selling beans with no code | None | Built in |',
  '',
  'My pick: start with **Astro** and plain CSS. It ships almost no JavaScript, so pages load instantly on phones, and you can add a subscription checkout later without a rewrite.',
].join('\n')

/** The pitch deck with its title slide's subtitle swapped, for the files clip. */
async function editedDeck(abs, from, to) {
  const JSZip = require('jszip')
  const zip = await JSZip.loadAsync(fs.readFileSync(abs))
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  zip.file('ppt/slides/slide1.xml', xml.replace(from, to))
  return zip.generateAsync({ type: 'nodebuffer' })
}

module.exports = function redditScript(message) {
  if (/series a/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'The subtitle lives in the title slide’s XML. Swap the round and date, keep the styling.', { tickMs: 28 })
        await tool(api, { category: 'command', name: 'Bash', title: 'unzip -p "Seed Pitch.pptx" ppt/slides/slide1.xml', output: '<a:t>Seed round · December 2026</a:t>', exitCode: 0, ms: 600 })
        const rel = 'kettle/docs/Seed Pitch.pptx'
        const buf = await editedDeck(path.join(api.ctx.codebasePath, rel), 'Seed round · December 2026', 'Series A · March 2027')
        await tool(api, { category: 'command', name: 'Bash', title: 'python3 scripts/pptx_set_text.py "Seed Pitch.pptx" 1 subtitle', output: 'Updated slide 1', exitCode: 0, ms: 600 })
        api.writeFile(rel, buf)
        return say(api, 'Updated the title slide: it now reads **Series A · March 2027**.')
      },
    }
  }
  if (/health|broken|links/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'Crawl the dev server from the widget, follow every link and asset, and grep the source for TODOs so it doubles as a pre-launch checklist.', { tickMs: 30 })
        await tool(api, { category: 'command', name: 'Bash', title: 'ls kettle/site', output: 'index.html  pricing.html  styles.css', exitCode: 0, ms: 500 })
        await tool(api, { category: 'mcp', name: 'card_create', title: 'Create widget “Site health check”', ms: 300 })
        await api.mcp('card_create', { kind: 'html', title: 'Site health check', content: healthHtml() })
        return say(api, 'Added a **Site health check** widget. It crawls `localhost:4174`, checks every page and asset, and lists the TODOs left in the source. It reruns every 15 seconds, or press **Run again**.')
      },
    }
  }
  if (/next/i.test(message) || /subscription/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'Compare Astro and Next.js for adding a recurring bean subscription later.', { tickMs: 28 })
        return say(
          api,
          'You don’t need Next.js for that. Astro can call **Stripe Checkout** from one small server route, and Stripe handles the recurring billing and the customer portal.\n\nReach for Next.js only if you want logged-in accounts with order history built into the site.',
          { tickMs: 28, wordsPerTick: 3 },
        )
      },
    }
  }
  if (/coffee/i.test(message) && /language|build/i.test(message)) {
    return {
      run: async (api) => {
        await think(api, 'A coffee site is mostly content: menu, story, maybe a bean subscription. Compare a few stacks by effort and how they handle checkout.', { tickMs: 30 })
        return say(api, REPLY, { tickMs: 26, wordsPerTick: 4 })
      },
    }
  }
  return undefined
}
