'use client'

import { createContext, useContext } from 'react'
import type { useContentCanvasModelAvailability } from '@/hooks/queries/content-canvas'
import type { useCollaborativeWorkflow } from '@/hooks/use-collaborative-workflow'

type CanvasBindings = Pick<
  ReturnType<typeof useCollaborativeWorkflow>,
  | 'collaborativeBatchAddBlocks'
  | 'collaborativeBatchRemoveEdges'
  | 'collaborativeBatchAddEdges'
  | 'collaborativeSetSubblockValue'
  | 'collaborativeUpdateBlockName'
> & {
  modelAvailability: ReturnType<typeof useContentCanvasModelAvailability>
}

// Subscribe once per canvas. Each workflow hook installs socket listeners and queue handlers.
export const CanvasBindingsContext = createContext<CanvasBindings | null>(null)

export function useCanvasBindings() {
  const bindings = useContext(CanvasBindingsContext)
  if (!bindings) throw new Error('Content nodes require a workflow canvas')
  return bindings
}
