// Links to cards (codeboard://card/<id>), used in agent replies, copied card references and pasted text.
/**
 * A card's link. Agents write [Title](codeboard://card/<id>) in replies (clicking it opens the card), and "Copy
 * card reference" puts one on the clipboard; pasting it into a thread's message box attaches the card.
 */
export const cardLink = (id: string) => `codeboard://card/${id}`
const CARD_LINK_SRC = String.raw`codeboard://card/([\w-]{1,80})`

/** The card id in a codeboard://card/<id> link, if it is one. */
export function cardIdFromLink(href: string): string | undefined {
  return new RegExp(`^${CARD_LINK_SRC}$`).exec(href.trim())?.[1]
}

/** Card links in pasted text, as Markdown links ([Title](link)) or bare links, with what's left of the text. */
export function extractCardLinks(text: string): { ids: string[]; rest: string } {
  const ids: string[] = []
  const rest = text
    .replace(new RegExp(String.raw`\[([^\]]*)\]\(${CARD_LINK_SRC}\)|${CARD_LINK_SRC}`, 'g'), (_m, _label: string, a?: string, b?: string) => {
      const id = a ?? b
      if (id && !ids.includes(id)) ids.push(id)
      return ''
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
  return { ids, rest }
}
