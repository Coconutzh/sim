/** @vitest-environment node */
import { expect, it, vi } from 'vitest'
import { registerEmitFunctions, restoreClosedTextDrafts, useOperationQueueStore } from './store'
import { readTextDrafts, saveTextDrafts } from './text-drafts'
import type { QueuedOperation } from './types'

function storage(): Storage {
  const rows = new Map<string, string>()
  return {
    get length() {
      return rows.size
    },
    key: (i) => Array.from(rows.keys())[i] ?? null,
    getItem: (k) => rows.get(k) ?? null,
    setItem: (k, v) => rows.set(k, v),
    removeItem: (k) => rows.delete(k),
    clear: () => rows.clear(),
  }
}
const draft: QueuedOperation = {
  id: 'edit1',
  workflowId: 'a',
  userId: 'u',
  status: 'processing',
  timestamp: Date.now(),
  retryCount: 1,
  operation: {
    target: 'subblock',
    operation: 'subblock-update',
    payload: { blockId: 'b', subblockId: 'contentHtml', value: 'new', expectedValue: 'old' },
  },
}
it('scopes closed drafts by user and canvas and ignores credential updates', () => {
  const disk = storage()
  saveTextDrafts(disk, [
    draft,
    {
      ...draft,
      id: 'secret',
      operation: {
        ...draft.operation,
        payload: { ...draft.operation.payload, subblockId: 'apiKey' },
      },
    },
  ])
  expect(disk.length).toBe(1)
  expect(readTextDrafts(disk, 'other', 'a')).toEqual([])
  expect(readTextDrafts(disk, 'u', 'other')).toEqual([])
  expect(readTextDrafts(disk, 'u', 'a')).toEqual([draft])
})
it('recovers only once in a fresh session and drops the copy on acknowledgement', () => {
  const disk = storage()
  saveTextDrafts(disk, [draft])
  vi.stubGlobal('window', { localStorage: disk, sessionStorage: storage() })
  const send = vi.fn()
  try {
    registerEmitFunctions(vi.fn(), send, vi.fn(), 'a', 'u')
    const render = vi.fn()
    restoreClosedTextDrafts('u', 'a', render)
    expect(render).toHaveBeenCalledWith('b', 'new')
    restoreClosedTextDrafts('u', 'a')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('b', 'contentHtml', 'new', 'edit1', 'a', 'old')
    useOperationQueueStore.getState().confirmOperation('edit1')
    expect(disk.length).toBe(0)
  } finally {
    registerEmitFunctions(vi.fn(), vi.fn(), vi.fn(), null)
    vi.unstubAllGlobals()
  }
})
it('ignores corrupt and expired drafts without losing recent ones', () => {
  const disk = storage()
  saveTextDrafts(disk, [draft, { ...draft, id: 'old', timestamp: 0 }])
  disk.setItem('sim:closed-text:v1:bad', '{')
  expect(readTextDrafts(disk, 'u', 'a')).toEqual([draft])
  expect(disk.length).toBe(1)
})

it('persists disconnected input before unload and coalesces edits with the original base', () => {
  const disk = storage()
  vi.stubGlobal('window', { localStorage: disk, sessionStorage: storage() })
  try {
    const queue = useOperationQueueStore.getState()
    queue.addToQueue(draft)
    expect(disk.length).toBe(1)
    queue.addToQueue({
      ...draft,
      id: 'edit2',
      operation: {
        ...draft.operation,
        payload: { ...draft.operation.payload, expectedValue: 'new', value: 'final' },
      },
    })
    const saved = readTextDrafts(disk, 'u', 'a')
    expect(saved).toHaveLength(1)
    expect(saved[0].operation.payload).toMatchObject({ value: 'final', expectedValue: 'old' })
  } finally {
    useOperationQueueStore.getState().cancelOperationsForWorkflow('a')
    vi.unstubAllGlobals()
  }
})

it('replays offline edits in order and retains unacknowledged and other canvas drafts', () => {
  const disk = storage()
  const second = {
    ...draft,
    id: 'second',
    timestamp: draft.timestamp + 1,
    operation: {
      ...draft.operation,
      payload: { ...draft.operation.payload, blockId: 'c', value: 'two' },
    },
  }
  const other = { ...draft, id: 'other', workflowId: 'other' }
  saveTextDrafts(disk, [second, other, draft])
  vi.stubGlobal('window', { localStorage: disk, sessionStorage: storage() })
  try {
    const render = vi.fn()
    registerEmitFunctions(vi.fn(), vi.fn(), vi.fn(), 'a', 'u')
    restoreClosedTextDrafts('u', 'a', render)
    expect(render.mock.calls).toEqual([['b', 'new'], ['c', 'two']])
    useOperationQueueStore.getState().confirmOperation('edit1')
    expect(readTextDrafts(disk, 'u', 'a').map((op) => op.id)).toEqual(['second'])
    useOperationQueueStore.getState().confirmOperation('second')
    expect(readTextDrafts(disk, 'u', 'a')).toEqual([])
    expect(readTextDrafts(disk, 'u', 'other')).toEqual([other])
  } finally {
    useOperationQueueStore.getState().cancelOperationsForWorkflow('a')
    registerEmitFunctions(vi.fn(), vi.fn(), vi.fn(), null)
    vi.unstubAllGlobals()
  }
})
