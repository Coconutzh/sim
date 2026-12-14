import { describe, expect, it } from 'vitest'
import { findAutoVideoContentReferenceEdge } from '@/lib/workflows/content-reference-edges'
import {
  findMatchingContentReferenceEdgeIds,
  normalizeContentReferences,
} from '@/lib/workflows/content-references'
import type { BlockState, WorkflowState } from '@/stores/workflows/workflow/types'
import { normalizeWorkflowState } from '@/stores/workflows/workflow/validation'

function createBlock(id: string, type: string): BlockState {
  return {
    id,
    type,
    name: id,
    position: { x: 0, y: 0 },
    enabled: true,
    horizontalHandles: true,
    advancedMode: false,
    triggerMode: false,
    height: 0,
    subBlocks: {},
    outputs: {},
    data: {},
    locked: false,
  }
}

describe('normalizeWorkflowState', () => {
  it('upgrades legacy content reference handle edges so they survive reload', () => {
    const workflowState: WorkflowState = {
      currentWorkflowId: 'workflow-1',
      blocks: {
        'text-1': createBlock('text-1', 'content'),
        'image-1': createBlock('image-1', 'content'),
      },
      edges: [
        {
          id: 'edge-1',
          source: 'text-1',
          target: 'image-1',
          sourceHandle: 'content-reference-source-right',
          targetHandle: 'content-reference-target-left',
          type: 'default',
          data: {},
        },
      ],
      loops: {},
      parallels: {},
    }

    const result = normalizeWorkflowState(workflowState)

    expect(result.warnings).toEqual([])
    expect(result.state.edges).toEqual([
      expect.objectContaining({
        id: 'edge-1',
        source: 'text-1',
        target: 'image-1',
        sourceHandle: 'content-reference-source-right',
        targetHandle: 'content-reference-target-left',
        type: 'workflowEdge',
        data: {
          kind: 'content_reference',
        },
      }),
    ])
  })

  const first = { sourceBlockId: 'first', sourceVariant: 'image', role: 'video_first_frame' }
  const last = { sourceBlockId: 'last', sourceVariant: 'image', role: 'video_last_frame' }

  function savedState(references: unknown[]): WorkflowState {
    const video = createBlock('video', 'content')
    video.subBlocks.contentReferences = {
      id: 'contentReferences',
      type: 'short-input',
      value: JSON.stringify(references),
    }
    return {
      currentWorkflowId: 'workflow-1',
      blocks: {
        video,
        first: createBlock('first', 'content'),
        last: createBlock('last', 'content'),
      },
      edges: ['first', 'last'].map((source) => ({
        id: source,
        source,
        target: 'video',
        sourceHandle: 'content-reference-source-right',
        targetHandle: 'content-reference-target-left',
        type: 'default',
        data: {},
      })),
      loops: {},
      parallels: {},
    }
  }

  it('recovers each saved video frame for subsequent replacement or removal', () => {
    const saved = savedState([last, first])
    const { state } = normalizeWorkflowState(saved)
    expect(findAutoVideoContentReferenceEdge(state.edges, 'video', 'video_first_frame')?.id).toBe(
      'first'
    )
    expect(findAutoVideoContentReferenceEdge(state.edges, 'video', 'video_last_frame')?.id).toBe(
      'last'
    )
    for (const reference of normalizeContentReferences([first, last])) {
      const ids = findMatchingContentReferenceEdgeIds({
        targetBlockId: 'video',
        reference,
        edges: state.edges,
      })
      expect(ids).toEqual([reference.sourceBlockId])
    }
    expect(normalizeWorkflowState(state).state.edges).toEqual(state.edges)
    expect(saved.edges[0].data).toEqual({})
  })

  it('does not guess a frame from conflicting references or ordinary image links', () => {
    const saved = savedState([
      first,
      { ...last, sourceBlockId: 'first' },
      { ...last, role: 'image_reference' },
    ])
    const { state } = normalizeWorkflowState(saved)
    expect(state.edges.map((edge) => edge.data?.autoLinkType)).toEqual([undefined, undefined])
  })

  it('preserves an explicit frame type and unrelated edge metadata', () => {
    const saved = savedState([first])
    saved.edges[0].data = { autoLinkType: 'video_last_frame', label: 'existing' }
    expect(normalizeWorkflowState(saved).state.edges[0].data).toMatchObject(saved.edges[0].data)
  })
})
