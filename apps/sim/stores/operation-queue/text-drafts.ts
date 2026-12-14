import { createLogger } from '@sim/logger'
import type { QueuedOperation } from './types'

const logger = createLogger('TextDrafts')
const prefix = 'sim:closed-text:v1:'
const maxAge = 7 * 24 * 60 * 60 * 1000

/** Only plain editor operations can survive a tab close. Never copy credential fields. */
export function isTextDraft(op: QueuedOperation): boolean {
  const change = op?.operation
  const data = change?.payload
  return (
    (op?.status === 'pending' || op?.status === 'processing') &&
    !!op.userId &&
    op.userId !== 'unknown' &&
    !!op.workflowId &&
    typeof op.id === 'string' &&
    Number.isFinite(op.timestamp) &&
    change?.target === 'subblock' &&
    change.operation === 'subblock-update' &&
    data?.subblockId === 'contentHtml' &&
    typeof data.blockId === 'string' &&
    typeof data.value === 'string'
  )
}

export function saveTextDrafts(storage: Storage, operations: QueuedOperation[]) {
  for (const op of operations.filter(isTextDraft)) {
    try {
      storage.setItem(prefix + op.id, JSON.stringify(op))
    } catch {
      logger.warn('Browser could not retain an unsynced text draft')
    }
  }
}

export function removeTextDraft(storage: Storage, id: string) {
  storage.removeItem(prefix + id)
}

/** Read only this editor's drafts, retaining the operation ID and merge base for retries. */
export function readTextDrafts(storage: Storage, userId: string, workflowId: string) {
  const drafts: QueuedOperation[] = []
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index)
    if (!key?.startsWith(prefix)) continue
    try {
      const op: QueuedOperation = JSON.parse(storage.getItem(key) ?? 'null')
      if (!isTextDraft(op) || key !== prefix + op.id || Date.now() - op.timestamp > maxAge) {
        storage.removeItem(key)
      } else if (op.userId === userId && op.workflowId === workflowId) {
        drafts.push(op)
      }
    } catch {
      storage.removeItem(key)
      logger.warn('Unreadable browser draft')
    }
  }
  return drafts.sort((a, b) => a.timestamp - b.timestamp)
}
