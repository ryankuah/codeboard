// The reference chip for a card, as threads receive it (header drags, "Ask agent", menus, the selection bar).
import type { Card, MessageRef } from '../core/model'
import { cardKind, deviceRefOf } from '../core/model'

/** A device card carries its device, so the agent knows which simulator to drive. */
export function cardRefOf(c: Card): MessageRef {
  const ck = cardKind(c)
  const device = ck === 'device' ? deviceRefOf(c) : undefined
  return {
    kind: 'card',
    id: c.id,
    title: c.title,
    cardKind: ck,
    artifactKind: ck,
    ...(c.asset ? { asset: c.asset } : {}),
    ...(device ? { device } : {}),
  }
}
