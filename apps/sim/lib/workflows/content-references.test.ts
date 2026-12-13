import { describe, expect, it } from 'vitest'
import { CONTENT_REFERENCE_EDGE_KIND } from '@/lib/workflows/content-reference-edges'
import {
  buildContentReferencePromptContext,
  buildStructuredContentReferenceContext,
  type ContentReferenceRecord,
  canContentNodeVariantReferenceSource,
  findMatchingContentReferenceEdgeIds,
  getAllowedReferenceSourceVariants,
  getAllowedReferencingContentNodeVariants,
  getContentReferenceCapability,
  getDefaultReferenceRole,
  getModelDisabledReason,
  inferContentReferencesFromCanvas,
  normalizeContentReferences,
  upsertContentReference,
} from '@/lib/workflows/content-references'

describe('content reference capabilities', () => {
  it('centralizes allowed target node variants for each referenced source variant', () => {
    expect(getAllowedReferencingContentNodeVariants('text')).toEqual([
      'text',
      'image',
      'video',
      'audio',
      'presentation',
    ])
    expect(getAllowedReferencingContentNodeVariants('image')).toEqual([
      'text',
      'image',
      'video',
      'presentation',
    ])
    expect(getAllowedReferencingContentNodeVariants('video')).toEqual(['text', 'presentation'])
    expect(getAllowedReferencingContentNodeVariants('audio')).toEqual(['video', 'presentation'])

    expect(
      getAllowedReferenceSourceVariants('image', 'gemini-3.1-flash-image-preview')
    ).not.toContain('video')
    expect(canContentNodeVariantReferenceSource('audio', 'image')).toBe(false)
    expect(canContentNodeVariantReferenceSource('video', 'audio')).toBe(true)
    expect(canContentNodeVariantReferenceSource('presentation', 'image')).toBe(true)
  })

  it('allows Gemini image models to reference both text and image nodes', () => {
    expect(getAllowedReferenceSourceVariants('image', 'gemini-3.1-flash-image-preview')).toEqual([
      'text',
      'image',
    ])
  })

  it('allows Jimeng image models to reference both text and image nodes', () => {
    expect(getAllowedReferenceSourceVariants('image', 'jimeng-4.5')).toEqual(['text', 'image'])
    expect(getAllowedReferenceSourceVariants('image', 'jimeng-4.0')).toEqual(['text', 'image'])
    expect(
      getDefaultReferenceRole({
        targetVariant: 'image',
        model: 'jimeng-4.5',
        sourceVariant: 'image',
      })
    ).toBe('image_reference')
  })

  it('lets Gemini text models keep image references but blocks switching to text-only models', () => {
    const references: ContentReferenceRecord[] = [
      {
        sourceBlockId: 'image-1',
        sourceVariant: 'image',
        role: 'image_reference',
      },
    ]

    expect(getContentReferenceCapability('text', 'gemini-2.5-flash').supportedRoles).toContain(
      'image_reference'
    )

    expect(
      getModelDisabledReason({
        targetVariant: 'text',
        model: 'glm-4.7',
        references,
      })
    ).toContain('image')
  })

  it('prevents GLM text models from selecting image nodes as references', () => {
    expect(getAllowedReferenceSourceVariants('text', 'glm-4.7')).toEqual(['text', 'video'])
  })

  it('resolves default reference roles from the centralized model capability matrix', () => {
    expect(
      getDefaultReferenceRole({
        targetVariant: 'text',
        model: 'gemini-2.5-flash',
        sourceVariant: 'image',
      })
    ).toBe('image_reference')
    expect(
      getDefaultReferenceRole({
        targetVariant: 'text',
        model: 'glm-4.7',
        sourceVariant: 'image',
      })
    ).toBeNull()
    expect(
      getDefaultReferenceRole({
        targetVariant: 'video',
        model: 'wan2.6-t2v',
        sourceVariant: 'text',
      })
    ).toBe('text_context')
    expect(
      getDefaultReferenceRole({
        targetVariant: 'video',
        model: 'wan2.6-i2v-flash',
        sourceVariant: 'image',
      })
    ).toBe('video_first_frame')
    expect(
      getDefaultReferenceRole({
        targetVariant: 'video',
        model: 'wan2.7-i2v',
        sourceVariant: 'audio',
      })
    ).toBe('audio_reference')
    expect(
      getDefaultReferenceRole({
        targetVariant: 'audio',
        model: 'suno-v5-beta',
        sourceVariant: 'image',
      })
    ).toBeNull()
    expect(
      getDefaultReferenceRole({
        targetVariant: 'presentation',
        model: 'codex-ppt-skill',
        sourceVariant: 'image',
      })
    ).toBe('image_reference')
  })

  it('returns slot-based video capabilities for the supported Wan models', () => {
    expect(getContentReferenceCapability('video', 'wan2.6-t2v')).toMatchObject({
      selectionMode: 'slot',
      slots: [],
    })

    expect(getContentReferenceCapability('video', 'wan2.6-i2v-flash')).toMatchObject({
      selectionMode: 'slot',
      slots: [{ role: 'video_first_frame', sourceVariants: ['image'] }],
    })

    expect(getContentReferenceCapability('video', 'wan2.7-i2v')).toMatchObject({
      selectionMode: 'slot',
      slots: [
        { role: 'video_first_frame', sourceVariants: ['image'] },
        { role: 'video_last_frame', sourceVariants: ['image'] },
      ],
    })
  })

  it('keeps first-frame and last-frame video references in separate slots', () => {
    const withFirst = upsertContentReference([], {
      sourceBlockId: 'image-first',
      sourceVariant: 'image',
      role: 'video_first_frame',
    })
    const withBoth = upsertContentReference(withFirst, {
      sourceBlockId: 'image-last',
      sourceVariant: 'image',
      role: 'video_last_frame',
    })
    const replacedLast = upsertContentReference(withBoth, {
      sourceBlockId: 'image-last-2',
      sourceVariant: 'image',
      role: 'video_last_frame',
    })

    expect(replacedLast).toEqual([
      {
        sourceBlockId: 'image-first',
        sourceVariant: 'image',
        role: 'video_first_frame',
      },
      {
        sourceBlockId: 'image-last-2',
        sourceVariant: 'image',
        role: 'video_last_frame',
      },
    ])
  })

  it('disables models that cannot satisfy the current references', () => {
    const references: ContentReferenceRecord[] = [
      {
        sourceBlockId: 'image-1',
        sourceVariant: 'image',
        role: 'image_reference',
      },
    ]

    expect(
      getModelDisabledReason({
        targetVariant: 'image',
        model: 'legacy-image-model',
        references,
      })
    ).toContain('image')

    expect(
      getModelDisabledReason({
        targetVariant: 'image',
        model: 'jimeng-4.5',
        references,
      })
    ).toBeNull()

    expect(
      getModelDisabledReason({
        targetVariant: 'image',
        model: 'gemini-3.1-flash-image-preview',
        references,
      })
    ).toBeNull()
  })

  it('allows persisted video frame capture references on image nodes without opening normal video image references', () => {
    expect(
      getModelDisabledReason({
        targetVariant: 'image',
        model: 'gemini-3.1-flash-image-preview',
        references: [
          {
            sourceBlockId: 'video-1',
            sourceVariant: 'video',
            role: 'video_frame_capture',
          },
        ],
      })
    ).toBeNull()
    expect(getAllowedReferenceSourceVariants('image', 'gemini-3.1-flash-image-preview')).toEqual([
      'text',
      'image',
    ])
  })

  it('keeps text models from using audio references while allowing compatible video references', () => {
    expect(
      getModelDisabledReason({
        targetVariant: 'text',
        model: 'gemini-2.5-flash',
        references: [
          {
            sourceBlockId: 'audio-1',
            sourceVariant: 'audio',
            role: 'audio_reference',
          },
        ],
      })
    ).toContain('audio')

    expect(
      getModelDisabledReason({
        targetVariant: 'video',
        model: 'wan2.6-i2v-flash',
        references: [
          {
            sourceBlockId: 'audio-1',
            sourceVariant: 'audio',
            role: 'audio_reference',
          },
        ],
      })
    ).toBeNull()
  })
})

describe('content reference prompt context', () => {
  it('normalizes references and drops invalid values', () => {
    expect(
      normalizeContentReferences([
        {
          sourceBlockId: 'text-1',
          sourceVariant: 'text',
          role: 'text_context',
        },
        {
          sourceBlockId: '',
          sourceVariant: 'audio',
          role: 'audio_reference',
        },
      ])
    ).toEqual([
      {
        sourceBlockId: 'text-1',
        sourceVariant: 'text',
        role: 'text_context',
      },
    ])
  })

  it('normalizes references from JSON string values persisted in hidden subblocks', () => {
    expect(
      normalizeContentReferences(
        JSON.stringify([
          {
            sourceBlockId: 'text-1',
            sourceVariant: 'text',
            role: 'text_context',
          },
        ])
      )
    ).toEqual([
      {
        sourceBlockId: 'text-1',
        sourceVariant: 'text',
        role: 'text_context',
      },
    ])
  })

  it('builds structured prompt context from mixed references', () => {
    const context = buildContentReferencePromptContext({
      references: [
        {
          sourceBlockId: 'text-1',
          sourceVariant: 'text',
          role: 'text_context',
        },
        {
          sourceBlockId: 'image-1',
          sourceVariant: 'image',
          role: 'image_reference',
        },
        {
          sourceBlockId: 'audio-1',
          sourceVariant: 'audio',
          role: 'audio_reference',
        },
      ],
      referencedNodes: {
        'text-1': {
          name: 'Scene Notes',
          variant: 'text',
          textContent: 'Neon alley, rainy night, reflective pavement.',
        },
        'image-1': {
          name: 'Moodboard',
          variant: 'image',
          file: {
            name: 'moodboard.png',
            url: 'https://example.com/moodboard.png',
          },
        },
        'audio-1': {
          name: 'Scratch Track',
          variant: 'audio',
          file: {
            name: 'scratch.mp3',
            url: 'https://example.com/scratch.mp3',
          },
        },
      },
    })

    expect(context).toContain('Referenced canvas context')
    expect(context).toContain('Scene Notes')
    expect(context).toContain('Neon alley, rainy night')
    expect(context).toContain('Moodboard')
    expect(context).toContain('https://example.com/moodboard.png')
    expect(context).toContain('Scratch Track')
    expect(context).toContain('https://example.com/scratch.mp3')
  })

  it('builds structured request context for downstream media models', () => {
    const context = buildStructuredContentReferenceContext({
      references: [
        {
          sourceBlockId: 'text-1',
          sourceVariant: 'text',
          role: 'text_context',
        },
        {
          sourceBlockId: 'image-1',
          sourceVariant: 'image',
          role: 'image_reference',
        },
      ],
      referencedNodes: {
        'text-1': {
          name: 'Prompt Notes',
          variant: 'text',
          textContent: 'Keep the scene quiet and cinematic.',
        },
        'image-1': {
          name: 'Board',
          variant: 'image',
          file: {
            id: 'workspace-file-1',
            name: 'board.png',
            url: 'https://example.com/board.png',
            key: 'workspace/board.png',
            size: 128,
            type: 'image/png',
          },
        },
      },
    })

    expect(context.text).toEqual(['Keep the scene quiet and cinematic.'])
    expect(context.images).toEqual([
      {
        id: 'workspace-file-1',
        name: 'board.png',
        url: 'https://example.com/board.png',
        key: 'workspace/board.png',
        size: 128,
        type: 'image/png',
        context: undefined,
        base64: undefined,
      },
    ])
  })

  it('builds image request context from workspace file paths without an explicit key', () => {
    const context = buildStructuredContentReferenceContext({
      references: [
        {
          sourceBlockId: 'image-1',
          sourceVariant: 'image',
          role: 'image_reference',
        },
      ],
      referencedNodes: {
        'image-1': {
          name: 'Referenced Image',
          variant: 'image',
          file: {
            id: 'workspace-file-1',
            name: 'source.png',
            path: '/api/files/serve/workspace%2Fws-1%2Fsource.png?context=workspace',
            size: 128,
            type: 'image/png',
          },
        },
      },
    })

    expect(context.images).toEqual([
      expect.objectContaining({
        id: 'workspace-file-1',
        name: 'source.png',
        url: '/api/files/serve/workspace%2Fws-1%2Fsource.png?context=workspace',
        key: 'workspace/ws-1/source.png',
        size: 128,
        type: 'image/png',
      }),
    ])
  })
})

describe('content reference canvas reconciliation', () => {
  it('infers legacy multi-select references from existing content edges', () => {
    const references = inferContentReferencesFromCanvas({
      targetBlockId: 'image-target',
      targetVariant: 'image',
      model: 'gemini-3.1-flash-image-preview',
      edges: [
        {
          id: 'edge-1',
          source: 'image-target',
          target: 'image-source',
          data: { kind: CONTENT_REFERENCE_EDGE_KIND },
        },
      ],
      candidateBlockIds: ['image-target', 'image-source'],
      resolveVariant: (blockId) => (blockId === 'image-source' ? 'image' : 'image'),
      resolveFileKey: () => null,
    })

    expect(references).toEqual([
      {
        sourceBlockId: 'image-source',
        sourceVariant: 'image',
        role: 'image_reference',
      },
    ])
  })

  it('infers missing video frame references from current video media by file key', () => {
    const references = inferContentReferencesFromCanvas({
      targetBlockId: 'video-target',
      targetVariant: 'video',
      model: 'wan2.7-i2v',
      edges: [],
      candidateBlockIds: ['video-target', 'image-first', 'image-last'],
      resolveVariant: (blockId) => (blockId === 'video-target' ? 'video' : 'image'),
      resolveFileKey: (blockId) =>
        blockId === 'image-first'
          ? 'workspace/first.png'
          : blockId === 'image-last'
            ? 'workspace/last.png'
            : null,
      videoMedia: [
        {
          type: 'first_frame',
          file: { key: 'workspace/first.png' },
        },
        {
          type: 'last_frame',
          file: { key: 'workspace/last.png' },
        },
      ],
    })

    expect(references).toEqual([
      {
        sourceBlockId: 'image-first',
        sourceVariant: 'image',
        role: 'video_first_frame',
      },
      {
        sourceBlockId: 'image-last',
        sourceVariant: 'image',
        role: 'video_last_frame',
      },
    ])
  })

  it('finds matching edges for both legacy and auto-linked references', () => {
    const edges = [
      {
        id: 'legacy-edge',
        source: 'text-target',
        target: 'image-source',
        data: { kind: CONTENT_REFERENCE_EDGE_KIND },
      },
      {
        id: 'video-edge',
        source: 'image-source',
        target: 'video-target',
        data: { kind: CONTENT_REFERENCE_EDGE_KIND, autoLinkType: 'video_first_frame' },
      },
    ]

    expect(
      findMatchingContentReferenceEdgeIds({
        targetBlockId: 'text-target',
        reference: {
          sourceBlockId: 'image-source',
          sourceVariant: 'image',
          role: 'text_context',
        },
        edges,
      })
    ).toEqual(['legacy-edge'])

    expect(
      findMatchingContentReferenceEdgeIds({
        targetBlockId: 'video-target',
        reference: {
          sourceBlockId: 'image-source',
          sourceVariant: 'image',
          role: 'video_first_frame',
        },
        edges,
      })
    ).toEqual(['video-edge'])
  })

  it('infers and matches video frame capture reference edges', () => {
    const edges = [
      {
        id: 'frame-capture-edge',
        source: 'video-source',
        target: 'image-target',
        data: { kind: CONTENT_REFERENCE_EDGE_KIND },
      },
    ]

    expect(
      inferContentReferencesFromCanvas({
        targetBlockId: 'image-target',
        targetVariant: 'image',
        model: 'jimeng-4.0',
        edges,
        candidateBlockIds: ['image-target', 'video-source'],
        resolveVariant: (id) => (id === 'video-source' ? 'video' : 'image'),
        resolveFileKey: () => null,
      })
    ).toEqual([])

    expect(
      inferContentReferencesFromCanvas({
        targetBlockId: 'image-target',
        targetVariant: 'image',
        generationKind: 'video_frame_capture',
        model: 'gemini-3.1-flash-image-preview',
        edges,
        candidateBlockIds: ['image-target', 'video-source'],
        resolveVariant: (blockId) => (blockId === 'video-source' ? 'video' : 'image'),
        resolveFileKey: () => null,
      })
    ).toEqual([
      {
        sourceBlockId: 'video-source',
        sourceVariant: 'video',
        role: 'video_frame_capture',
      },
    ])

    expect(
      findMatchingContentReferenceEdgeIds({
        targetBlockId: 'image-target',
        reference: {
          sourceBlockId: 'video-source',
          sourceVariant: 'video',
          role: 'video_frame_capture',
        },
        edges,
      })
    ).toEqual(['frame-capture-edge'])
  })
})
