// The reference chip for a card, as threads receive it (header drags, "Ask agent", menus, the selection bar).
import { baseName, cardFileOf, titleFromPath } from '../core/files'
import type { Card, MessageRef } from '../core/model'
import { cardKind, deviceRefOf } from '../core/model'

/** A device card carries its device, so the agent knows which simulator to drive. */
export function cardRefOf(c: Card): MessageRef {
  const ck = cardKind(c)
  // Cards normally omit the extension in their header. Keep it in the message, but respect custom captions.
  const file = cardFileOf(c)
  const device = ck === 'device' ? deviceRefOf(c) : undefined
  return {
    kind: 'card',
    id: c.id,
    title: file && c.title === titleFromPath(file) ? baseName(file) : c.title,
    cardKind: ck,
    artifactKind: ck,
    ...(c.asset ? { asset: c.asset } : {}),
    ...(device ? { device } : {}),
  }
}
