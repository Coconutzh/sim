/** @vitest-environment node */
import { afterEach, expect, it, vi } from 'vitest'
import { generateEmbeddings, generateSearchEmbedding, getConfiguredEmbeddingModel } from '@/lib/knowledge/embeddings'

vi.mock('@/lib/core/config/env', () => ({
  env: { KB_DASHSCOPE_API_KEY: 'test', KB_EMBEDDING_MODEL: 'text-embedding-v4' },
  envNumber: () => 2,
}))
vi.mock('@/lib/api-key/byok', () => ({ getBYOKKey: vi.fn() }))
vi.mock('@/lib/core/config/api-keys', () => ({ getRotatingApiKey: vi.fn() }))
vi.mock('@/lib/tokenization', () => ({ batchByTokenLimit: (input: string[]) => [input] }))
afterEach(() => { vi.unstubAllGlobals() })

it('indexes and queries in the same 1536-dimensional space and preserves batch order', async () => {
  const model = getConfiguredEmbeddingModel()
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings')
    const body = JSON.parse(String(init.body))
    expect(body).toMatchObject({ model: 'text-embedding-v4', dimensions: 1536 })
    expect(body.input.length).toBeLessThanOrEqual(10)
    return Response.json({ usage: { total_tokens: 5 }, data: body.input.map((text: string, index: number) =>
      ({ index, embedding: Array(1536).fill(Number(text)) })).reverse() })
  })
  vi.stubGlobal('fetch', send)
  const texts = Array.from({ length: 11 }, (_, i) => String(i))
  const result = await generateEmbeddings(texts, model)
  expect(result.embeddings.map(row => String(row[0]))).toEqual(texts)
  expect(await generateSearchEmbedding('7', model)).toEqual(result.embeddings[7])
  expect(send).toHaveBeenCalledTimes(3)
})
