import {
  CONTENT_REFERENCE_EDGE_KIND,
  CONTENT_REFERENCE_SOURCE_HANDLE_PREFIX,
  CONTENT_REFERENCE_TARGET_HANDLE_PREFIX,
  type ContentReferenceAutoLinkType,
} from '@/lib/workflows/content-reference-edges'
import { normalizeContentReferences } from '@/lib/workflows/content-references'
import { validateEdges } from '@/stores/workflows/workflow/edge-validation'
import type { WorkflowState } from '@/stores/workflows/workflow/types'
import { generateLoopBlocks, generateParallelBlocks } from '@/stores/workflows/workflow/utils'

export interface NormalizationResult {
  state: WorkflowState
  warnings: string[]
}

function isContainerType(type: string | undefined): boolean {
  return type === 'loop' || type === 'parallel'
}

function hasContentReferenceHandles(edge: {
  sourceHandle?: string | null
  targetHandle?: string | null
}): boolean {
  return (
    typeof edge.sourceHandle === 'string' &&
    edge.sourceHandle.startsWith(CONTENT_REFERENCE_SOURCE_HANDLE_PREFIX) &&
    typeof edge.targetHandle === 'string' &&
    edge.targetHandle.startsWith(CONTENT_REFERENCE_TARGET_HANDLE_PREFIX)
  )
}

export function normalizeWorkflowState(workflowState: WorkflowState): NormalizationResult {
  const warnings: string[] = []
  const blocks = structuredClone(workflowState.blocks || {})

  for (const [blockId, block] of Object.entries(blocks)) {
    if (!block?.type || !block?.name) {
      warnings.push(`Dropped invalid block "${blockId}" because it is missing type or name`)
      delete blocks[blockId]
    }
  }

  for (const [blockId, block] of Object.entries(blocks)) {
    const parentId = block.data?.parentId
    if (!parentId) {
      continue
    }

    const parentBlock = blocks[parentId]
    const parentIsValidContainer = Boolean(parentBlock && isContainerType(parentBlock.type))

    if (!parentIsValidContainer || parentId === blockId) {
      warnings.push(`Cleared invalid parentId for block "${blockId}"`)
      block.data = {
        ...(block.data || {}),
        parentId: undefined,
        extent: undefined,
      }
      continue
    }

    if (block.data?.extent !== 'parent') {
      block.data = {
        ...(block.data || {}),
        extent: 'parent',
      }
    }
  }

  /** Persisted edges keep their handles but omit data. Only infer directed frame links
   * from an unambiguous source in the receiving block's saved references. */
  const frameLinks = new Map<string, Map<string, ContentReferenceAutoLinkType | null>>()
  function frameRole(target: string, source: string) {
    let links = frameLinks.get(target)
    if (!links) {
      links = new Map<string, ContentReferenceAutoLinkType | null>()
      const value = blocks[target].subBlocks?.contentReferences?.value
      for (const { sourceBlockId, sourceVariant, role } of normalizeContentReferences(value)) {
        if (
          sourceVariant !== 'image' ||
          (role !== 'video_first_frame' && role !== 'video_last_frame')
        )
          continue
        links.set(sourceBlockId, links.has(sourceBlockId) ? null : role)
      }
      frameLinks.set(target, links)
    }
    return links.get(source)
  }

  const normalizedEdges = (workflowState.edges || []).map((edge) => {
    if (
      hasContentReferenceHandles(edge) &&
      blocks[edge.source]?.type === 'content' &&
      blocks[edge.target]?.type === 'content'
    ) {
      const autoLinkType = edge.data?.autoLinkType ?? frameRole(edge.target, edge.source)
      return {
        ...edge,
        type: edge.type === 'workflowEdge' ? edge.type : 'workflowEdge',
        data: {
          ...(edge.data || {}),
          kind: CONTENT_REFERENCE_EDGE_KIND,
          ...(autoLinkType ? { autoLinkType } : {}),
        },
      }
    }

    return edge
  })

  const edgeValidation = validateEdges(normalizedEdges, blocks)
  warnings.push(
    ...edgeValidation.dropped.map(({ edge, reason }) => `Dropped edge "${edge.id}": ${reason}`)
  )

  return {
    state: {
      ...workflowState,
      blocks,
      edges: edgeValidation.valid,
      loops: generateLoopBlocks(blocks),
      parallels: generateParallelBlocks(blocks),
    },
    warnings,
  }
}
