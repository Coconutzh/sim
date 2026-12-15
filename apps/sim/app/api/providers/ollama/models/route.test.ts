/** @vitest-environment node */
import { NextRequest } from 'next/server'
import { afterEach, expect, it, vi } from 'vitest'
import { GET } from './route'

const { log, config } = vi.hoisted(() => ({
  log: { debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  config: { OLLAMA_URL: '' },
}))
vi.mock('@sim/logger', () => ({ createLogger: () => log }))
vi.mock('@/lib/core/config/env', () => ({ env: config }))
vi.mock('@/lib/core/utils/urls', () => ({ getOllamaUrl: () => 'http://localhost:11434' }))
vi.mock('@/providers/utils', () => ({ isProviderBlacklisted: () => false }))
vi.mock('@/lib/core/utils/with-route-handler', () => ({ withRouteHandler: (fn: unknown) => fn }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([
  ['', 'ECONNREFUSED', 0],
  ['http://localhost:11434', 'ECONNREFUSED', 1],
  ['', 'ETIMEDOUT', 1],
] as const)('handles %s %s without hiding configured failures', async (url, code, errors) => {
  config.OLLAMA_URL = url
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed', { cause: { code } })))
  const response = await GET(new NextRequest('http://localhost/api/providers/ollama/models'), {})
  expect(await response.json()).toEqual({ models: [] })
  expect(log.error).toHaveBeenCalledTimes(errors)
})
