import { createLogger } from '@sim/logger'
import { create } from 'zustand'
import { isTextDraft, readTextDrafts, removeTextDraft, saveTextDrafts } from './text-drafts'
import type { OperationQueueState, QueuedOperation } from './types'

function isBlockStillPresent(blockId: string | undefined): boolean {
  if (!blockId) return true
  try {
    const { useWorkflowStore } = require('@/stores/workflows/workflow/store')
    return Boolean(useWorkflowStore.getState().blocks[blockId])
  } catch {
    return true
  }
}

const logger = createLogger('OperationQueue')

/** Timeout for subblock/variable operations before considering them failed */
const SUBBLOCK_VARIABLE_TIMEOUT_MS = 15000
/** Timeout for structural operations before considering them failed */
const STRUCTURAL_TIMEOUT_MS = 5000
/** Maximum retry attempts for subblock/variable operations */
const SUBBLOCK_VARIABLE_MAX_RETRIES = 5
/** Maximum retry attempts for structural operations */
const STRUCTURAL_MAX_RETRIES = 3
/** Maximum retry delay cap for subblock/variable operations */
const SUBBLOCK_VARIABLE_MAX_RETRY_DELAY_MS = 3000
/** Base retry delay multiplier (1s, 2s, 3s for linear) */
const RETRY_DELAY_BASE_MS = 1000

const retryTimeouts = new Map<string, NodeJS.Timeout>()
const operationTimeouts = new Map<string, NodeJS.Timeout>()
const DEFAULT_WORKFLOW_DRAIN_TIMEOUT_MS = 20000
const OPERATION_QUEUE_STORAGE_KEY = 'sim:operation-queue:v1'
const OPERATION_QUEUE_PERSIST_DELAY_MS = 250
const BATCH_UPDATE_POSITIONS_OPERATION = 'batch-update-positions'
const BLOCKS_TARGET = 'blocks'
let pendingPersistOperations: QueuedOperation[] | null = null
let persistOperationsTimeout: ReturnType<typeof setTimeout> | null = null

let emitWorkflowOperation:
  | ((
      workflowId: string,
      operation: string,
      target: string,
      payload: any,
      operationId?: string
    ) => void)
  | null = null
let emitSubblockUpdate:
  | ((
      blockId: string,
      subblockId: string,
      value: any,
      operationId: string | undefined,
      workflowId: string,
      expectedValue?: string | null
    ) => void)
  | null = null
let emitVariableUpdate:
  | ((
      variableId: string,
      field: string,
      value: any,
      operationId: string | undefined,
      workflowId: string
    ) => void)
  | null = null

function getOperationQueueStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage ?? null
  } catch {
    return null
  }
}

function normalizePersistedOperations(operations: unknown): QueuedOperation[] {
  if (!Array.isArray(operations)) return []

  return operations
    .filter((operation): operation is QueuedOperation => {
      if (!operation || typeof operation !== 'object') return false
      const candidate = operation as Partial<QueuedOperation>
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.workflowId === 'string' &&
        typeof candidate.userId === 'string' &&
        typeof candidate.timestamp === 'number' &&
        typeof candidate.retryCount === 'number' &&
        candidate.operation !== undefined
      )
    })
    .map((operation) => ({
      ...operation,
      status: 'pending',
    }))
}

function loadPersistedOperations(): QueuedOperation[] {
  const storage = getOperationQueueStorage()
  if (!storage) return []

  try {
    const raw = storage.getItem(OPERATION_QUEUE_STORAGE_KEY)
    if (!raw) return []

    const parsed = JSON.parse(raw) as { operations?: unknown }
    return normalizePersistedOperations(parsed.operations)
  } catch (error) {
    logger.warn('Failed to load persisted operation queue', { error })
    return []
  }
}

function persistOperations(operations: QueuedOperation[]): void {
  const storage = getOperationQueueStorage()
  if (!storage) return

  try {
    const recoverableOperations = operations.filter(
      (operation) => operation.status === 'pending' || operation.status === 'processing'
    )

    if (recoverableOperations.length === 0) {
      storage.removeItem(OPERATION_QUEUE_STORAGE_KEY)
      return
    }

    storage.setItem(
      OPERATION_QUEUE_STORAGE_KEY,
      JSON.stringify({ operations: recoverableOperations })
    )
  } catch (error) {
    logger.warn('Failed to persist operation queue', { error, operationCount: operations.length })
  }
}

function flushPendingPersistOperations(): void {
  const pendingOperations = pendingPersistOperations
  pendingPersistOperations = null
  if (persistOperationsTimeout) {
    clearTimeout(persistOperationsTimeout)
    persistOperationsTimeout = null
  }
  if (!pendingOperations) return

  persistOperations(pendingOperations)
}

function schedulePersistOperations(operations: QueuedOperation[]): void {
  pendingPersistOperations = operations
  if (persistOperationsTimeout) return

  const timeout = setTimeout(flushPendingPersistOperations, OPERATION_QUEUE_PERSIST_DELAY_MS)
  if (typeof timeout === 'object' && 'unref' in timeout && typeof timeout.unref === 'function') {
    timeout.unref()
  }
  persistOperationsTimeout = timeout
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (event) => {
    if (!useOperationQueueStore.getState().operations.some(isTextDraft)) return
    event.preventDefault()
    event.returnValue = true
  })
  window.addEventListener('pagehide', (event) => {
    flushPendingPersistOperations()
    if (event.persisted) return
    try {
      saveTextDrafts(window.localStorage, useOperationQueueStore.getState().operations)
    } catch {
      logger.warn('Local draft storage is unavailable')
    }
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushPendingPersistOperations()
    }
  })
}

function getBatchPositionUpdateIds(operation: QueuedOperation['operation']): string[] | null {
  if (
    operation.operation !== BATCH_UPDATE_POSITIONS_OPERATION ||
    operation.target !== BLOCKS_TARGET ||
    !Array.isArray(operation.payload?.updates)
  ) {
    return null
  }

  const ids = operation.payload.updates
    .map((update: unknown) =>
      update && typeof update === 'object' && typeof (update as { id?: unknown }).id === 'string'
        ? (update as { id: string }).id
        : null
    )
    .filter((id: string | null): id is string => Boolean(id))

  if (ids.length !== operation.payload.updates.length) return null

  return ids.sort()
}

function hasSameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function clearOperationTimers(operationId: string): void {
  const retryTimeout = retryTimeouts.get(operationId)
  if (retryTimeout) {
    clearTimeout(retryTimeout)
    retryTimeouts.delete(operationId)
  }

  const operationTimeout = operationTimeouts.get(operationId)
  if (operationTimeout) {
    clearTimeout(operationTimeout)
    operationTimeouts.delete(operationId)
  }
}

export function restoreClosedTextDrafts(
  userId: string,
  workflowId: string,
  onRestore?: (blockId: string, html: string) => void
) {
  try {
    const drafts = readTextDrafts(window.localStorage, userId, workflowId)
    /** The sender does not receive its own unchanged broadcast. Restore its local view too. */
    for (const draft of drafts) {
      const { blockId, value } = draft.operation.payload
      onRestore?.(blockId, value)
    }
    restoreOperations(drafts.map((op) => ({ ...op, status: 'pending', retryCount: 0 })))
  } catch {
    logger.warn('Could not read local text drafts')
  }
}

export function rehydratePersistedOperationQueue(): void {
  restoreOperations(loadPersistedOperations())
}

function restoreOperations(persistedOperations: QueuedOperation[]) {
  if (persistedOperations.length === 0) return

  const state = useOperationQueueStore.getState()
  const existingIds = new Set(state.operations.map((operation) => operation.id))
  const restoredOperations = persistedOperations.filter(
    (operation) => !existingIds.has(operation.id)
  )
  if (restoredOperations.length === 0) return

  const workflowVersionBumps = restoredOperations.reduce<Record<string, number>>(
    (acc, operation) => {
      acc[operation.workflowId] = (acc[operation.workflowId] ?? 0) + 1
      return acc
    },
    {}
  )

  useOperationQueueStore.setState((currentState) => ({
    operations: [...currentState.operations, ...restoredOperations],
    workflowOperationVersions: {
      ...currentState.workflowOperationVersions,
      ...Object.fromEntries(
        Object.entries(workflowVersionBumps).map(([workflowId, bump]) => [
          workflowId,
          (currentState.workflowOperationVersions[workflowId] ?? 0) + bump,
        ])
      ),
    },
    hasOperationError: false,
  }))

  useOperationQueueStore.getState().processNextOperation()
}

export function registerEmitFunctions(
  workflowEmit: (
    workflowId: string,
    operation: string,
    target: string,
    payload: any,
    operationId?: string
  ) => void,
  subblockEmit: (
    blockId: string,
    subblockId: string,
    value: any,
    operationId: string | undefined,
    workflowId: string,
    expectedValue?: string | null
  ) => void,
  variableEmit: (
    variableId: string,
    field: string,
    value: any,
    operationId: string | undefined,
    workflowId: string
  ) => void,
  workflowId: string | null,
  userId?: string
) {
  currentUserId = userId
  emitWorkflowOperation = workflowEmit
  emitSubblockUpdate = subblockEmit
  emitVariableUpdate = variableEmit
  currentRegisteredWorkflowId = workflowId
  if (workflowId) {
    useOperationQueueStore.getState().processNextOperation()
  }
}

let currentUserId: string | undefined
let currentRegisteredWorkflowId: string | null = null

export function isWorkflowRoomConnected(workflowId: string | null) {
  return Boolean(workflowId && workflowId === currentRegisteredWorkflowId)
}

export const useOperationQueueStore = create<OperationQueueState>((set, get) => ({
  operations: loadPersistedOperations(),
  workflowOperationVersions: {},
  isProcessing: false,
  hasOperationError: false,

  addToQueue: (operation) => {
    set((state) => ({
      workflowOperationVersions: {
        ...state.workflowOperationVersions,
        [operation.workflowId]: (state.workflowOperationVersions[operation.workflowId] ?? 0) + 1,
      },
    }))

    let shouldDropPendingOperation = (_op: QueuedOperation) => false

    if (
      operation.operation.operation === 'subblock-update' &&
      operation.operation.target === 'subblock'
    ) {
      const { blockId, subblockId } = operation.operation.payload
      shouldDropPendingOperation = (op) =>
        op.status === 'pending' &&
        op.workflowId === operation.workflowId &&
        op.operation.operation === 'subblock-update' &&
        op.operation.target === 'subblock' &&
        op.operation.payload?.blockId === blockId &&
        op.operation.payload?.subblockId === subblockId
    }

    if (
      operation.operation.operation === 'variable-update' &&
      operation.operation.target === 'variable'
    ) {
      const { variableId, field } = operation.operation.payload
      shouldDropPendingOperation = (op) =>
        op.status === 'pending' &&
        op.workflowId === operation.workflowId &&
        op.operation.operation === 'variable-update' &&
        op.operation.target === 'variable' &&
        op.operation.payload?.variableId === variableId &&
        op.operation.payload?.field === field
    }

    const batchPositionIds = getBatchPositionUpdateIds(operation.operation)
    if (batchPositionIds) {
      shouldDropPendingOperation = (op) => {
        if (
          op.status !== 'pending' ||
          op.workflowId !== operation.workflowId ||
          op.operation.operation !== BATCH_UPDATE_POSITIONS_OPERATION ||
          op.operation.target !== BLOCKS_TARGET
        ) {
          return false
        }

        const existingIds = getBatchPositionUpdateIds(op.operation)
        return Boolean(existingIds && hasSameIds(existingIds, batchPositionIds))
      }
    }

    const state = get()

    const existingOp = state.operations.find((op) => op.id === operation.id)
    if (existingOp) {
      logger.debug('Skipping duplicate operation ID', {
        operationId: operation.id,
        existingStatus: existingOp.status,
      })
      return
    }

    const operationPayloadJson =
      operation.operation.target === 'block' ? null : JSON.stringify(operation.operation.payload)

    const duplicateContent = state.operations.find(
      (op) =>
        !shouldDropPendingOperation(op) &&
        op.operation.operation === operation.operation.operation &&
        op.operation.target === operation.operation.target &&
        op.workflowId === operation.workflowId &&
        ((operation.operation.target === 'block' &&
          op.operation.payload?.id === operation.operation.payload?.id) ||
          (operation.operation.target !== 'block' &&
            JSON.stringify(op.operation.payload) === operationPayloadJson))
    )

    const isReplaceStateWorkflowOp =
      operation.operation.target === 'workflow' && operation.operation.operation === 'replace-state'

    if (duplicateContent && !isReplaceStateWorkflowOp) {
      logger.debug('Skipping duplicate operation content', {
        operationId: operation.id,
        existingOperationId: duplicateContent.id,
        operation: operation.operation.operation,
        target: operation.operation.target,
        existingStatus: duplicateContent.status,
        payload:
          operation.operation.target === 'block'
            ? { id: operation.operation.payload?.id }
            : operation.operation.payload,
      })
      return
    }

    const queuedOp: QueuedOperation = {
      ...operation,
      timestamp: Date.now(),
      retryCount: 0,
      status: 'pending',
    }

    logger.debug('Adding operation to queue', {
      operationId: queuedOp.id,
      operation: queuedOp.operation,
    })

    const droppedOperations = state.operations.filter((op) => shouldDropPendingOperation(op))
    const first = droppedOperations[0]?.operation.payload
    if (first?.subblockId === 'contentHtml' && first.expectedValue !== undefined) {
      queuedOp.operation = {
        ...queuedOp.operation,
        payload: { ...queuedOp.operation.payload, expectedValue: first.expectedValue },
      }
    }
    droppedOperations.forEach((op) => clearOperationTimers(op.id))

    set((state) => ({
      operations: [...state.operations.filter((op) => !shouldDropPendingOperation(op)), queuedOp],
    }))

    get().processNextOperation()
  },

  confirmOperation: (operationId) => {
    const state = get()
    const operation = state.operations.find((op) => op.id === operationId)
    const newOperations = state.operations.filter((op) => op.id !== operationId)

    const retryTimeout = retryTimeouts.get(operationId)
    if (retryTimeout) {
      clearTimeout(retryTimeout)
      retryTimeouts.delete(operationId)
    }

    const operationTimeout = operationTimeouts.get(operationId)
    if (operationTimeout) {
      clearTimeout(operationTimeout)
      operationTimeouts.delete(operationId)
    }

    logger.debug('Removing operation from queue', {
      operationId,
      remainingOps: newOperations.length,
    })

    set({ operations: newOperations, isProcessing: false })

    get().processNextOperation()
  },

  failOperation: (operationId: string, retryable = true, lockedBlock = false) => {
    const state = get()
    const operation = state.operations.find((op) => op.id === operationId)
    if (!operation) {
      logger.warn('Attempted to fail operation that does not exist in queue', { operationId })
      return
    }

    const operationTimeout = operationTimeouts.get(operationId)
    if (operationTimeout) {
      clearTimeout(operationTimeout)
      operationTimeouts.delete(operationId)
    }

    if (!retryable && lockedBlock) {
      clearOperationTimers(operationId)
      set((s) => ({
        operations: s.operations.filter((op) => op.id !== operationId),
        isProcessing: operation.status === 'processing' ? false : s.isProcessing,
      }))
      get().processNextOperation()
      return
    }

    if (!retryable) {
      const targetBlockId = operation.operation.payload?.blockId || operation.operation.payload?.id
      if (targetBlockId && !isBlockStillPresent(targetBlockId)) {
        logger.debug('Dropping failed operation for deleted block', {
          operationId,
          blockId: targetBlockId,
        })
        set((s) => ({
          operations: s.operations.filter((op) => op.id !== operationId),
          isProcessing: false,
        }))
        get().processNextOperation()
        return
      }

      logger.error(
        'Operation failed with non-retryable error - state out of sync, triggering offline mode',
        {
          operationId,
          operation: operation.operation.operation,
          target: operation.operation.target,
        }
      )

      get().triggerOfflineMode()
      return
    }

    const isSubblockOrVariable =
      (operation.operation.operation === 'subblock-update' &&
        operation.operation.target === 'subblock') ||
      (operation.operation.operation === 'variable-update' &&
        operation.operation.target === 'variable')

    const maxRetries = isSubblockOrVariable ? SUBBLOCK_VARIABLE_MAX_RETRIES : STRUCTURAL_MAX_RETRIES

    if (operation.retryCount < maxRetries) {
      const newRetryCount = operation.retryCount + 1
      // Faster retries for subblock/variable, exponential for structural
      const delay = isSubblockOrVariable
        ? Math.min(RETRY_DELAY_BASE_MS * newRetryCount, SUBBLOCK_VARIABLE_MAX_RETRY_DELAY_MS)
        : 2 ** newRetryCount * RETRY_DELAY_BASE_MS

      logger.warn(
        `Operation failed, retrying in ${delay}ms (attempt ${newRetryCount}/${maxRetries})`,
        {
          operationId,
          retryCount: newRetryCount,
          operation: operation.operation.operation,
        }
      )

      set((state) => ({
        operations: state.operations.map((op) =>
          op.id === operationId
            ? { ...op, retryCount: newRetryCount, status: 'pending' as const }
            : op
        ),
        isProcessing: false,
      }))

      const timeout = setTimeout(() => {
        retryTimeouts.delete(operationId)
        get().processNextOperation()
      }, delay)

      retryTimeouts.set(operationId, timeout)
    } else {
      logger.error('Operation failed after max retries, triggering offline mode', {
        operationId,
        operation: operation.operation.operation,
        retryCount: operation.retryCount,
      })
      get().triggerOfflineMode()
    }
  },

  handleOperationTimeout: (operationId: string) => {
    const state = get()
    const operation = state.operations.find((op) => op.id === operationId)
    if (!operation) {
      logger.debug('Ignoring timeout for operation not in queue', { operationId })
      return
    }

    logger.warn('Operation timeout detected - treating as failure to trigger retries', {
      operationId,
    })

    get().failOperation(operationId)
  },

  processNextOperation: () => {
    const state = get()

    if (state.isProcessing) {
      return
    }

    if (!currentRegisteredWorkflowId) {
      return
    }

    const nextOperation = state.operations.find(
      (op) =>
        op.status === 'pending' &&
        op.workflowId === currentRegisteredWorkflowId &&
        (!currentUserId || op.userId === currentUserId)
    )
    if (!nextOperation) {
      return
    }

    set((state) => ({
      operations: state.operations.map((op) =>
        op.id === nextOperation.id ? { ...op, status: 'processing' as const } : op
      ),
      isProcessing: true,
    }))

    logger.debug('Processing operation sequentially', {
      operationId: nextOperation.id,
      operation: nextOperation.operation,
      retryCount: nextOperation.retryCount,
    })

    const { operation: op, target, payload } = nextOperation.operation
    if (op === 'subblock-update' && target === 'subblock') {
      if (emitSubblockUpdate) {
        emitSubblockUpdate(
          payload.blockId,
          payload.subblockId,
          payload.value,
          nextOperation.id,
          nextOperation.workflowId,
          payload.expectedValue
        )
      }
    } else if (op === 'variable-update' && target === 'variable') {
      if (emitVariableUpdate) {
        emitVariableUpdate(
          payload.variableId,
          payload.field,
          payload.value,
          nextOperation.id,
          nextOperation.workflowId
        )
      }
    } else {
      if (emitWorkflowOperation) {
        emitWorkflowOperation(nextOperation.workflowId, op, target, payload, nextOperation.id)
      }
    }

    const isSubblockOrVariable =
      (nextOperation.operation.operation === 'subblock-update' &&
        nextOperation.operation.target === 'subblock') ||
      (nextOperation.operation.operation === 'variable-update' &&
        nextOperation.operation.target === 'variable')
    const timeoutDuration = isSubblockOrVariable
      ? SUBBLOCK_VARIABLE_TIMEOUT_MS
      : STRUCTURAL_TIMEOUT_MS

    const timeoutId = setTimeout(() => {
      logger.warn(`Operation timeout - no server response after ${timeoutDuration}ms`, {
        operationId: nextOperation.id,
        operation: nextOperation.operation.operation,
      })
      operationTimeouts.delete(nextOperation.id)
      get().handleOperationTimeout(nextOperation.id)
    }, timeoutDuration)

    operationTimeouts.set(nextOperation.id, timeoutId)
  },

  hasPendingOperations: (workflowId: string) => {
    return get().operations.some((op) => op.workflowId === workflowId)
  },

  waitForWorkflowOperations: (
    workflowId: string,
    timeoutMs = DEFAULT_WORKFLOW_DRAIN_TIMEOUT_MS
  ) => {
    if (!get().hasPendingOperations(workflowId)) {
      return Promise.resolve(true)
    }

    return new Promise((resolve) => {
      let unsubscribe = () => {}
      const timeout = setTimeout(() => {
        unsubscribe()
        resolve(false)
      }, timeoutMs)

      unsubscribe = useOperationQueueStore.subscribe((state) => {
        if (state.hasOperationError) {
          clearTimeout(timeout)
          unsubscribe()
          resolve(false)
          return
        }

        if (!state.operations.some((op) => op.workflowId === workflowId)) {
          clearTimeout(timeout)
          unsubscribe()
          resolve(true)
        }
      })
    })
  },

  cancelOperationsForBlock: (blockId: string) => {
    logger.debug('Canceling all operations for block', { blockId })

    const state = get()
    const operationsToCancel = state.operations.filter((op) => {
      const { target, payload, operation } = op.operation

      if (target === 'block' && payload?.id === blockId) return true

      if (target === 'subblock' && payload?.blockId === blockId) return true

      if (target === 'blocks') {
        if (operation === 'batch-add-blocks' && Array.isArray(payload?.blocks)) {
          return payload.blocks.some((b: { id: string }) => b.id === blockId)
        }
        if (operation === 'batch-remove-blocks' && Array.isArray(payload?.ids)) {
          return payload.ids.includes(blockId)
        }
        if (operation === 'batch-update-positions' && Array.isArray(payload?.updates)) {
          return payload.updates.some((u: { id: string }) => u.id === blockId)
        }
      }

      return false
    })

    operationsToCancel.forEach((op) => {
      const operationTimeout = operationTimeouts.get(op.id)
      if (operationTimeout) {
        clearTimeout(operationTimeout)
        operationTimeouts.delete(op.id)
      }

      const retryTimeout = retryTimeouts.get(op.id)
      if (retryTimeout) {
        clearTimeout(retryTimeout)
        retryTimeouts.delete(op.id)
      }
    })

    const newOperations = state.operations.filter((op) => {
      const { target, payload, operation } = op.operation

      if (target === 'block' && payload?.id === blockId) return false

      if (target === 'subblock' && payload?.blockId === blockId) return false

      if (target === 'blocks') {
        if (operation === 'batch-add-blocks' && Array.isArray(payload?.blocks)) {
          if (payload.blocks.some((b: { id: string }) => b.id === blockId)) return false
        }
        if (operation === 'batch-remove-blocks' && Array.isArray(payload?.ids)) {
          if (payload.ids.includes(blockId)) return false
        }
        if (operation === 'batch-update-positions' && Array.isArray(payload?.updates)) {
          if (payload.updates.some((u: { id: string }) => u.id === blockId)) return false
        }
      }

      return true
    })

    set({
      operations: newOperations,
      isProcessing: false,
    })

    logger.debug('Cancelled operations for block', {
      blockId,
      cancelledOperations: operationsToCancel.length,
    })

    get().processNextOperation()
  },

  cancelOperationsForVariable: (variableId: string) => {
    logger.debug('Canceling all operations for variable', { variableId })

    const state = get()
    const operationsToCancel = state.operations.filter(
      (op) =>
        (op.operation.target === 'variable' && op.operation.payload?.variableId === variableId) ||
        (op.operation.target === 'variable' &&
          op.operation.payload?.sourceVariableId === variableId)
    )

    operationsToCancel.forEach((op) => {
      const operationTimeout = operationTimeouts.get(op.id)
      if (operationTimeout) {
        clearTimeout(operationTimeout)
        operationTimeouts.delete(op.id)
      }

      const retryTimeout = retryTimeouts.get(op.id)
      if (retryTimeout) {
        clearTimeout(retryTimeout)
        retryTimeouts.delete(op.id)
      }
    })

    const newOperations = state.operations.filter(
      (op) =>
        !(
          (op.operation.target === 'variable' && op.operation.payload?.variableId === variableId) ||
          (op.operation.target === 'variable' &&
            op.operation.payload?.sourceVariableId === variableId)
        )
    )

    set({
      operations: newOperations,
      isProcessing: false,
    })

    logger.debug('Cancelled operations for variable', {
      variableId,
      cancelledOperations: operationsToCancel.length,
    })

    get().processNextOperation()
  },

  cancelOperationsForWorkflow: (workflowId: string) => {
    const state = get()
    retryTimeouts.forEach((timeout, opId) => {
      const op = state.operations.find((o) => o.id === opId)
      if (op && op.workflowId === workflowId) {
        clearTimeout(timeout)
        retryTimeouts.delete(opId)
      }
    })
    operationTimeouts.forEach((timeout, opId) => {
      const op = state.operations.find((o) => o.id === opId)
      if (op && op.workflowId === workflowId) {
        clearTimeout(timeout)
        operationTimeouts.delete(opId)
      }
    })
    set((s) => ({
      operations: s.operations.filter((op) => op.workflowId !== workflowId),
      isProcessing: false,
    }))
  },

  triggerOfflineMode: () => {
    logger.error('Operation failed after retries - triggering offline mode')

    retryTimeouts.forEach((timeout) => clearTimeout(timeout))
    retryTimeouts.clear()
    operationTimeouts.forEach((timeout) => clearTimeout(timeout))
    operationTimeouts.clear()

    set({
      operations: [],
      isProcessing: false,
      hasOperationError: true,
    })
  },

  clearError: () => {
    set({ hasOperationError: false })
  },
}))

useOperationQueueStore.subscribe((state, previousState) => {
  if (state.operations === previousState.operations) return
  if (typeof window !== 'undefined') {
    const latest = state.operations.at(-1)
    if (latest && isTextDraft(latest) && !isWorkflowRoomConnected(latest.workflowId)) {
      try {
        saveTextDrafts(window.localStorage, [latest])
      } catch {
        logger.warn('Local draft storage unavailable')
      }
    }
    const retained = new Set(state.operations.map((op) => op.id))
    for (const op of previousState.operations) {
      if (!isTextDraft(op) || retained.has(op.id)) continue
      try {
        removeTextDraft(window.localStorage, op.id)
      } catch {
        logger.warn('Local draft cleanup unavailable')
      }
    }
  }
  schedulePersistOperations(state.operations)
})

/**
 * Hook to access operation queue state and actions.
 * Uses getState() for actions to avoid unnecessary re-renders.
 * Only subscribes to the specific state values needed.
 */
export function useOperationQueue() {
  const hasOperationError = useOperationQueueStore((state) => state.hasOperationError)

  const actions = useOperationQueueStore.getState()

  return {
    get queue() {
      return useOperationQueueStore.getState().operations
    },
    get isProcessing() {
      return useOperationQueueStore.getState().isProcessing
    },
    hasOperationError,
    addToQueue: actions.addToQueue,
    confirmOperation: actions.confirmOperation,
    failOperation: actions.failOperation,
    processNextOperation: actions.processNextOperation,
    hasPendingOperations: actions.hasPendingOperations,
    waitForWorkflowOperations: actions.waitForWorkflowOperations,
    cancelOperationsForBlock: actions.cancelOperationsForBlock,
    cancelOperationsForVariable: actions.cancelOperationsForVariable,
    triggerOfflineMode: actions.triggerOfflineMode,
    clearError: actions.clearError,
  }
}
