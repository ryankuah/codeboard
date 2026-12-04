import type { FeedItem, Project } from './model.ts'

export function requestChain(feed: FeedItem[], item?: FeedItem) {
  const result: FeedItem[] = []
  while (item && !result.includes(item)) {
    result.unshift(item)
    const id: string | undefined = item.continuation?.target ?? item.revises
    item = id ? feed.find(f => f.id === id) : undefined
  }
  return result
}

export function workContext(p: Project, item: FeedItem): string {
  if (item.continuation || item.revises) {
    const prior = requestChain(p.feed, item).slice(0, -1)
    return [
      'This message continues the following work, oldest first:',
      ...prior.map(f => JSON.stringify({
        request: f.message, node: f.here, create: f.create, reply: f.turn?.reply,
        proposal: f.turn?.review?.status,
        edits: f.turn?.review?.edits.filter(e => !e.state).map(e => [e.node, e.detail]),
        saved: f.turn?.review?.edits.filter(e => e.state === 'accepted').map(e => [e.node, e.detail]),
        rejected: f.turn?.review?.edits.filter(e => e.state === 'rejected').map(e => [e.node, e.detail]),
        conflicts: f.turn?.review?.conflicts,
      })),
      'Honor the latest correction. For a planning change, produce one complete revised proposal against the saved plan, preserving all still-requested work and unresolved decisions. Previously applied work, and edits listed as saved, are already in the plan. Leave out edits the user rejected and respect discarded proposals. For a question only, answer from the prior results without modifying the draft, and end with a separate @answer line.',
    ].join('\n')
  }
  const candidates = p.feed.filter(f => item.candidates?.includes(f.id))
  if (!candidates.length) return ''
  return [
    'Before using tools, decide whether the new message continues one of these in-flight requests. Match the actual topic, intent and references. A shared branch alone is insufficient.',
    ...candidates.map(f => JSON.stringify({ id: f.id, node: f.here, requests: requestChain(p.feed, f).map(x => x.message) })),
    'For a correction, replacement or clarification that changes ongoing work, return only "@route steer ID". For an additional step or question that depends on its result, return only "@route queue ID". Use the exact matching request ID. In either case stop before editing.',
    'For independent work, proceed immediately in this draft and return the normal proposal or answer. Do not incorporate unrelated unfinished work.',
  ].join('\n')
}

export function readRoute(reply: string, f: FeedItem) {
  if (f.continuation || !f.candidates?.length || !/^@route\b/m.test(reply)) return
  const match = /^@route (steer|queue) ([\w-]+)$/.exec(reply.trim())
  if (!match || !f.candidates.includes(match[2])) throw new Error('The planner returned an unknown follow-up target.')
  return { kind: match[1] as 'steer' | 'queue', target: match[2] }
}

/** A candidate may itself have been corrected while the new message was being classified. */
export function currentTarget(feed: FeedItem[], id: string, incoming: FeedItem) {
  let target = feed.find(f => f.id === id)
  const seen = new Set<string>()
  while (target && !seen.has(target.id)) {
    seen.add(target.id)
    const next = feed.find(f => f.id !== incoming.id && f.continuation?.target === target!.id && feed.indexOf(f) < feed.indexOf(incoming))
    if (!next) break
    target = next
  }
  return target
}

export function waitingForContext(p: Project, item: FeedItem) {
  if (!item.continuation) return false
  const target = currentTarget(p.feed, item.continuation.target, item)
  if (!target) return false
  if (item.continuation.kind === 'queue' && target.pending !== undefined) return true
  // An earlier message can still route to the same target. Resolve those links in send order.
  const lineage = new Set(requestChain(p.feed, target).map(f => f.id))
  return p.feed.slice(p.feed.indexOf(target) + 1, p.feed.indexOf(item)).some(f =>
    f.pending !== undefined && !f.continuation && f.candidates?.some(id => lineage.has(id)))
}

export function reviewBusy(p: Project, id: string) {
  return p.feed.some(f => f.pending !== undefined &&
    (f.revises === id || f.applies === id || f.continuation?.target === id))
}
