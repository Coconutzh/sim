/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setupSubblocksHandlers } from '@/handlers/subblocks'
import type { AuthenticatedSocket } from '@/middleware/auth'
import type { IRoomManager } from '@/rooms'

const { transaction } = vi.hoisted(() => ({ transaction: vi.fn() }))
const { currentAccess } = vi.hoisted(() => ({
  currentAccess: vi.fn().mockResolvedValue({ hasAccess: true, role: 'write' }),
}))
vi.mock('@/middleware/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/middleware/permissions')>()),
  verifyWorkflowAccess: currentAccess,
}))

vi.mock('@sim/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: () => [{ id: 'w' }] }) }) }),
    transaction,
  },
}))
vi.mock('@sim/workflow-authz', () => ({
  assertWorkflowMutable: vi.fn(),
  WorkflowLockedError: class extends Error {},
}))

describe('subblock edit receipts', () => {
  const receipts = new Set<string>()
  const base = '<p>Draft</p>'
  const block = { id: 'b', locked: false, data: {}, subBlocks: { contentHtml: { value: base } } }
  const persist = vi.fn()
  const emit = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    receipts.clear()
    block.locked = false
    block.subBlocks = { contentHtml: { value: base } }
    transaction.mockImplementation(async (run) =>
      run({
        select: () => ({
          from: () => ({
            where: () => {
              return Object.assign([structuredClone(block)], { for: () => [] })
            },
          }),
        }),
        insert: () => ({
          values: ({ key }: { key: string }) => ({
            onConflictDoNothing: () => ({
              returning: () => {
                if (receipts.has(key)) return []
                receipts.add(key)
                return [{ key }]
              },
            }),
          }),
        }),
        update: () => ({
          set: (data: Pick<typeof block, 'subBlocks'>) => ({
            where: () => {
              persist()
              block.subBlocks = data.subBlocks
            },
          }),
        }),
      })
    )
  })

  async function send(socketId: string, operationId: string, text: string, userId = 'a') {
    const on = vi.fn()
    const channel = { emit, except: () => ({ emit }) }
    const manager = {
      io: { to: () => channel },
      isReady: () => true,
      getWorkflowIdForSocket: () => 'w',
      getUserSession: () => ({ userId }),
      hasWorkflowRoom: () => true,
      getWorkflowUsers: () => [{ socketId, role: 'write' }],
      updateUserActivity: vi.fn(),
    }
    setupSubblocksHandlers(
      { id: socketId, on, emit } as unknown as AuthenticatedSocket,
      manager as unknown as IRoomManager
    )
    await on.mock.calls[0][1]({
      blockId: 'b',
      subblockId: 'contentHtml',
      expectedValue: base,
      value: `<p>Draft ${text}</p>`,
      operationId,
    })
  }

  it('confirms a late retry on another socket without applying the edit twice', async () => {
    await send('first', 'op', 'A')
    await send('second', 'op', 'B', 'b')
    await send('reconnected', 'op', 'A')
    expect(block.subBlocks.contentHtml.value).toBe('<p>Draft A B</p>')
    expect(persist).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenLastCalledWith(
      'operation-confirmed',
      expect.objectContaining({ operationId: 'op' })
    )
  })

  it('rejects locked nodes without a receipt or success, then permits an unlocked retry', async () => {
    block.locked = true
    await send('first', 'op', 'A')
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('operation-failed', {
      operationId: 'op',
      retryable: false,
      error: 'Block is locked',
    })
    expect(receipts.size).toBe(0)
    expect(persist).not.toHaveBeenCalled()
    block.locked = false
    await send('second', 'op', 'A')
    expect(block.subBlocks.contentHtml.value).toBe('<p>Draft A</p>')
  })
})
