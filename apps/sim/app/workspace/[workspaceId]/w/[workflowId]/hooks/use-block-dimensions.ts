import { useEffect } from 'react'
import { useStoreApi, useUpdateNodeInternals } from 'reactflow'
import { useWorkflowStore } from '@/stores/workflows/workflow/store'

interface BlockDimensions {
  width: number
  height: number
}

interface UseBlockDimensionsOptions {
  blockId: string
  calculateDimensions: () => BlockDimensions
  dependencies: React.DependencyList
}

// Each provider has a stable getState function. Flush sibling measurements
// together, without sharing updates across simultaneous canvas instances.
const pending = new WeakMap<object, Map<string, BlockDimensions>>()

/**
 * Hook to manage deterministic block dimensions without ResizeObserver.
 * Calculates dimensions based on content structure and updates the store.
 *
 * @param options - Configuration for dimension calculation
 * @param options.blockId - The ID of the block
 * @param options.calculateDimensions - Function that returns current dimensions
 * @param options.dependencies - Dependencies that trigger recalculation
 */
export function useBlockDimensions({
  blockId,
  calculateDimensions,
  dependencies,
}: UseBlockDimensionsOptions) {
  const updateNodeInternals = useUpdateNodeInternals()
  const updateBlockLayoutMetrics = useWorkflowStore((state) => state.updateBlockLayoutMetrics)
  const { getState } = useStoreApi()
  useEffect(() => {
    const dimensions = calculateDimensions()
    let batch = pending.get(getState)
    if (!batch) {
      const updates = new Map<string, BlockDimensions>()
      batch = updates
      pending.set(getState, updates)
      queueMicrotask(() => {
        pending.delete(getState)
        if (!updates.size) return
        updateBlockLayoutMetrics(updates)
        updateNodeInternals([...updates.keys()])
      })
    }
    batch.set(blockId, dimensions)
    return () => {
      if (batch.get(blockId) === dimensions) batch.delete(blockId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId, getState, updateBlockLayoutMetrics, updateNodeInternals, ...dependencies])
}
