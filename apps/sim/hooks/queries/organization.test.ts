/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest'
import { useOrganization, useOrganizations } from './organization'

const mocks = vi.hoisted(() => ({
  enabled: false,
  list: vi.fn(async () => ({ data: [{ id: 'team' }] })),
  getFullOrganization: vi.fn(async () => ({ data: { id: 'team' } })),
  query: vi.fn(),
}))
vi.mock('@/lib/core/config/feature-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/config/feature-flags')>()),
  get isOrganizationsEnabled() {
    return mocks.enabled
  },
}))
vi.mock('@/lib/auth/auth-client', () => ({ client: { organization: mocks } }))
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: mocks.query,
}))

describe('optional organization plugin', () => {
  it('does not call missing routes when disabled, including explicit refetch', async () => {
    mocks.enabled = false
    useOrganizations()
    useOrganization('team')
    const [list, detail] = mocks.query.mock.calls.slice(-2).map(([options]) => options)
    expect(await list.queryFn({})).toEqual({ organizations: [], activeOrganization: null })
    expect(detail.enabled).toBe(false)
    expect(await detail.queryFn({})).toBeNull()
    expect(mocks.list).not.toHaveBeenCalled()
    expect(mocks.getFullOrganization).not.toHaveBeenCalled()
  })

  it('retains organization queries when the plugin is enabled', async () => {
    mocks.enabled = true
    useOrganizations()
    const options = mocks.query.mock.calls.at(-1)?.[0]
    expect(await options.queryFn({})).toEqual({
      organizations: [{ id: 'team' }],
      activeOrganization: { id: 'team' },
    })
  })
})
