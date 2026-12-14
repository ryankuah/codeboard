import assert from 'node:assert/strict'
import test from 'node:test'
import { groupTrace } from './trace.ts'
import type { TraceItem } from './model.ts'

type Tool = Extract<TraceItem, { kind: 'tool' }>
const call = (id: string, name: string, status: Tool['status'] = 'completed'): Tool =>
  ({ id, kind: 'tool', category: 'mcp', name, status, input: id })

test('MCP calls share server and tool groups across other activity, preserving original step numbers', () => {
  const search = { ...call('3', 'Search'), category: 'web' as const }
  const [aria, web, board, other] = groupTrace([
    call('1', 'aria.snapshot'), call('2', 'aria.navigate', 'failed'), search,
    call('4', 'codeboard.snapshot'), call('5', 'mcp__aria__snapshot', 'running'), call('6', 'Custom tool'),
  ])
  assert.deepEqual(web, { kind: 'item', item: search })
  assert.ok(aria.kind === 'server' && board.kind === 'server' && other.kind === 'server')
  assert.equal(aria.group.label, 'aria')
  assert.equal(aria.group.count, 3)
  assert.equal(aria.group.busy, true)
  assert.equal(aria.group.failed, 1)
  assert.deepEqual([...aria.group.tools.keys()], ['snapshot', 'navigate'])
  const snapshots = aria.group.tools.get('snapshot')!
  assert.deepEqual(snapshots.calls.map(({ step, item }) => [step, item.input]), [[1, '1'], [5, '5']])
  assert.equal(snapshots.busy, true)
  assert.equal(snapshots.failed, 0)
  assert.equal(board.group.count, 1)
  assert.equal(other.group.tools.has('Custom tool'), true)
})
