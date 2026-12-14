/**
 * @vitest-environment node
 */
import {
  auditMock,
  authMock,
  authMockFns,
  createMockRequest,
  permissionsMock,
  permissionsMockFns,
  posthogServerMock,
  schemaMock,
} from '@sim/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGetWorkspaceInvitePolicy,
  mockValidateInvitationsAllowed,
  mockValidateSeatAvailability,
  mockGetUserOrganization,
  mockCreatePendingInvitation,
  mockSendInvitationEmail,
  mockCancelPendingInvitation,
  mockFindPendingGrantForWorkspaceEmail,
  mockListInvitationsForWorkspaces,
  mockDbResults,
} = vi.hoisted(() => ({
  mockGetWorkspaceInvitePolicy: vi.fn(),
  mockValidateInvitationsAllowed: vi.fn().mockResolvedValue(undefined),
  mockValidateSeatAvailability: vi.fn(),
  mockGetUserOrganization: vi.fn(),
  mockCreatePendingInvitation: vi.fn(),
  mockSendInvitationEmail: vi.fn(),
  mockCancelPendingInvitation: vi.fn(),
  mockFindPendingGrantForWorkspaceEmail: vi.fn(),
  mockListInvitationsForWorkspaces: vi.fn().mockResolvedValue([]),
  mockDbResults: { value: [] as any[] },
}))

vi.mock('@sim/db', () => ({
  db: {
    select: vi.fn().mockImplementation(() => {
      const chain: any = {}
      chain.from = vi.fn().mockReturnValue(chain)
      chain.innerJoin = vi.fn().mockReturnValue(chain)
      chain.where = vi.fn().mockReturnValue(chain)
      chain.limit = vi
        .fn()
        .mockImplementation(() => Promise.resolve(mockDbResults.value.shift() || []))
      chain.then = vi.fn().mockImplementation((callback: (rows: any[]) => unknown) => {
        const result = mockDbResults.value.shift() || []
        return Promise.resolve(callback ? callback(result) : result)
      })
      return chain
    }),
  },
}))

vi.mock('@sim/db/schema', () => schemaMock)

vi.mock('@/lib/auth', () => authMock)

vi.mock('@/lib/workspaces/permissions/utils', () => permissionsMock)

vi.mock('@/lib/workspaces/policy', () => ({
  getWorkspaceInvitePolicy: mockGetWorkspaceInvitePolicy,
  isOrganizationWorkspace: (ws: {
    workspaceMode?: string | null
    organizationId?: string | null
  }) => ws.workspaceMode === 'organization' && !!ws.organizationId,
}))

vi.mock('@/lib/billing/validation/seat-management', () => ({
  validateSeatAvailability: mockValidateSeatAvailability,
}))

vi.mock('@/lib/billing/organizations/membership', () => ({
  getUserOrganization: mockGetUserOrganization,
}))

vi.mock('@/lib/invitations/send', () => ({
  createPendingInvitation: mockCreatePendingInvitation,
  sendInvitationEmail: mockSendInvitationEmail,
  cancelPendingInvitation: mockCancelPendingInvitation,
  findPendingGrantForWorkspaceEmail: mockFindPendingGrantForWorkspaceEmail,
}))

vi.mock('@/lib/invitations/core', () => ({
  normalizeEmail: (email: string) => email.trim().toLowerCase(),
  listInvitationsForWorkspaces: mockListInvitationsForWorkspaces,
}))

vi.mock('@/ee/access-control/utils/permission-check', () => ({
  validateInvitationsAllowed: mockValidateInvitationsAllowed,
  InvitationsNotAllowedError: class InvitationsNotAllowedError extends Error {},
}))

vi.mock('@sim/audit', () => auditMock)

vi.mock('@/lib/posthog/server', () => posthogServerMock)

vi.mock('@/lib/core/telemetry', () => ({
  PlatformEvents: {
    workspaceMemberInvited: vi.fn(),
  },
}))

const mockGetSession = authMockFns.mockGetSession
const mockCheckWorkspaceAccess = permissionsMockFns.mockCheckWorkspaceAccess
const mockGetWorkspaceWithOwner = permissionsMockFns.mockGetWorkspaceWithOwner
const mockHasWorkspaceAdminAccess = permissionsMockFns.mockHasWorkspaceAdminAccess

import { UPGRADE_TO_INVITE_REASON } from '@/lib/workspaces/policy-constants'
import { POST } from '@/app/api/workspaces/invitations/batch/route'
import { GET } from './route'

describe('POST /api/workspaces/invitations/batch', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockDbResults.value = []
    mockGetSession.mockResolvedValue({
      user: { id: 'user-1', email: 'owner@test.com', name: 'Owner User' },
    })
    mockGetWorkspaceWithOwner.mockResolvedValue({
      id: 'workspace-1',
      name: 'Workspace',
      ownerId: 'user-1',
      organizationId: null,
      workspaceMode: 'grandfathered_shared',
      billedAccountUserId: 'user-1',
    })
    mockCheckWorkspaceAccess.mockResolvedValue({
      exists: true,
      hasAccess: true,
      canWrite: true,
      workspace: {
        id: 'workspace-1',
        name: 'Workspace',
        ownerId: 'user-1',
        organizationId: null,
        workspaceMode: 'grandfathered_shared',
        billedAccountUserId: 'user-1',
      },
    })
    mockHasWorkspaceAdminAccess.mockResolvedValue(true)
    mockValidateInvitationsAllowed.mockResolvedValue(undefined)
    mockGetWorkspaceInvitePolicy.mockResolvedValue({
      allowed: true,
      reason: null,
      requiresSeat: false,
      organizationId: null,
      upgradeRequired: false,
    })
    mockValidateSeatAvailability.mockResolvedValue({
      canInvite: true,
      currentSeats: 1,
      maxSeats: 5,
      availableSeats: 4,
    })
    mockGetUserOrganization.mockResolvedValue(null)
    mockCreatePendingInvitation.mockResolvedValue({
      invitationId: 'inv-1',
      token: 'tok-1',
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    })
    mockSendInvitationEmail.mockResolvedValue({ success: true })
    mockFindPendingGrantForWorkspaceEmail.mockResolvedValue(null)
  })

  it('blocks invites for personal workspaces with an explicit shared-member error', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Personal Workspace',
      ownerId: 'user-1',
      organizationId: null,
      workspaceMode: 'personal',
      billedAccountUserId: 'user-1',
    })
    mockCheckWorkspaceAccess.mockResolvedValueOnce({
      exists: true,
      hasAccess: true,
      canWrite: true,
      workspace: {
        id: 'workspace-1',
        name: 'Personal Workspace',
        ownerId: 'user-1',
        organizationId: null,
        workspaceMode: 'personal',
        billedAccountUserId: 'user-1',
      },
    })

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(403)
    expect(data.error).toBe('Personal canvases do not support shared members')
    expect(data.upgradeRequired).toBeUndefined()
    expect(mockGetWorkspaceInvitePolicy).not.toHaveBeenCalled()
  })

  it('does not reveal foreign personal workspace details through stale admin rows', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Personal Workspace',
      ownerId: 'owner-2',
      organizationId: null,
      workspaceMode: 'personal',
      billedAccountUserId: 'owner-2',
    })
    mockCheckWorkspaceAccess.mockResolvedValueOnce({
      exists: true,
      hasAccess: false,
      canWrite: false,
      workspace: {
        id: 'workspace-1',
        name: 'Personal Workspace',
        ownerId: 'owner-2',
        organizationId: null,
        workspaceMode: 'personal',
        billedAccountUserId: 'owner-2',
      },
    })
    mockHasWorkspaceAdminAccess.mockResolvedValueOnce(false)

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(404)
    expect(data.error).toBe('Canvas not found')
    expect(mockGetWorkspaceInvitePolicy).not.toHaveBeenCalled()
  })

  it('blocks invites for grandfathered workspaces without a team plan', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Grandfathered Workspace',
      ownerId: 'user-1',
      organizationId: null,
      workspaceMode: 'grandfathered_shared',
      billedAccountUserId: 'user-1',
    })
    mockGetWorkspaceInvitePolicy.mockResolvedValueOnce({
      allowed: false,
      reason: UPGRADE_TO_INVITE_REASON,
      requiresSeat: false,
      organizationId: null,
      upgradeRequired: true,
    })

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(403)
    expect(data.upgradeRequired).toBe(true)
    expect(mockCreatePendingInvitation).not.toHaveBeenCalled()
  })

  it('reports org-owned invites as failed when the organization has no available seats', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Org Workspace',
      ownerId: 'user-1',
      organizationId: 'org-1',
      workspaceMode: 'organization',
      billedAccountUserId: 'owner-1',
    })
    mockGetWorkspaceInvitePolicy.mockResolvedValueOnce({
      allowed: true,
      reason: null,
      requiresSeat: true,
      organizationId: 'org-1',
      upgradeRequired: false,
    })
    mockValidateSeatAvailability.mockResolvedValueOnce({
      canInvite: false,
      reason: 'No available seats. Currently using 5 of 5 seats.',
      currentSeats: 5,
      maxSeats: 5,
      availableSeats: 0,
    })
    mockDbResults.value = [[]]

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(false)
    expect(data.failed).toEqual([
      {
        email: 'new@example.com',
        error: 'No available seats. Currently using 5 of 5 seats.',
      },
    ])
    expect(mockValidateSeatAvailability).toHaveBeenCalledWith('org-1', 1)
    expect(mockCreatePendingInvitation).not.toHaveBeenCalled()
  })

  it('creates an external workspace invitation for users already in another organization', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Org Workspace',
      ownerId: 'user-1',
      organizationId: 'org-1',
      workspaceMode: 'organization',
      billedAccountUserId: 'owner-1',
    })
    mockCheckWorkspaceAccess.mockResolvedValueOnce({
      exists: true,
      hasAccess: true,
      canWrite: true,
      workspace: {
        id: 'workspace-1',
        name: 'Org Workspace',
        ownerId: 'user-1',
        organizationId: 'org-1',
        workspaceMode: 'organization',
        billedAccountUserId: 'owner-1',
      },
    })
    mockGetWorkspaceInvitePolicy.mockResolvedValueOnce({
      allowed: true,
      reason: null,
      requiresSeat: true,
      organizationId: 'org-1',
      upgradeRequired: false,
    })
    mockGetUserOrganization.mockResolvedValueOnce({
      organizationId: 'org-2',
      role: 'member',
      memberId: 'member-1',
    })
    mockDbResults.value = [[{ id: 'existing-user', email: 'new@example.com' }], []]

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(true)
    expect(data.invitations[0].membershipIntent).toBe('external')
    expect(mockValidateSeatAvailability).not.toHaveBeenCalled()
    expect(mockCreatePendingInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'workspace',
        email: 'new@example.com',
        organizationId: 'org-1',
        membershipIntent: 'external',
        grants: [{ workspaceId: 'workspace-1', permission: 'read' }],
      })
    )
  })

  it('persists an in-app invitation without sending email', async () => {
    vi.stubEnv('INVITATION_DELIVERY_MODE', 'in_app')
    mockDbResults.value = [[]]
    const response = await POST(
      createMockRequest('POST', {
        workspaceId: 'workspace-1',
        invitations: [{ email: 'member@example.com', permission: 'read' }],
      })
    )
    expect(await response.json()).toMatchObject({
      success: true,
      successful: ['member@example.com'],
    })
    expect(mockCreatePendingInvitation).toHaveBeenCalledTimes(1)
    expect(mockSendInvitationEmail).not.toHaveBeenCalled()
  })

  it('creates a unified workspace invitation for a grandfathered workspace', async () => {
    vi.stubEnv('INVITATION_DELIVERY_MODE', 'email')
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Grandfathered Workspace',
      ownerId: 'user-1',
      organizationId: null,
      workspaceMode: 'grandfathered_shared',
      billedAccountUserId: 'user-1',
    })
    mockDbResults.value = [[]]

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'write' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(true)
    expect(mockCreatePendingInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'workspace',
        email: 'new@example.com',
        organizationId: null,
        grants: [{ workspaceId: 'workspace-1', permission: 'write' }],
      })
    )
    expect(mockSendInvitationEmail).toHaveBeenCalled()
    expect(mockValidateSeatAvailability).not.toHaveBeenCalled()
  })

  it('lets a workspace owner invite users without an explicit admin permission row', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Owner Workspace',
      ownerId: 'user-1',
      organizationId: null,
      workspaceMode: 'grandfathered_shared',
      billedAccountUserId: 'user-1',
    })
    mockDbResults.value = [[], []]

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'owner-path@example.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(true)
    expect(data.successful).toEqual(['owner-path@example.com'])
    expect(mockCreatePendingInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        inviterId: 'user-1',
        grants: [{ workspaceId: 'workspace-1', permission: 'read' }],
      })
    )
  })

  it('rejects inviting the workspace owner even without an explicit permission row', async () => {
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Owner Workspace',
      ownerId: 'user-1',
      organizationId: null,
      workspaceMode: 'grandfathered_shared',
      billedAccountUserId: 'user-1',
    })
    mockDbResults.value = [[{ id: 'user-1', email: 'owner@test.com' }], []]

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'owner@test.com', permission: 'read' }],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(false)
    expect(data.failed).toEqual([
      {
        email: 'owner@test.com',
        error: 'owner@test.com already has access to this canvas',
      },
    ])
    expect(mockCreatePendingInvitation).not.toHaveBeenCalled()
  })

  it('creates multiple workspace invitations in one batch request', async () => {
    vi.stubEnv('INVITATION_DELIVERY_MODE', 'email')
    mockDbResults.value = [[], []]
    mockCreatePendingInvitation
      .mockResolvedValueOnce({
        invitationId: 'inv-1',
        token: 'tok-1',
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      })
      .mockResolvedValueOnce({
        invitationId: 'inv-2',
        token: 'tok-2',
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      })

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [
        { email: 'first@example.com', permission: 'read' },
        { email: 'second@example.com', permission: 'write' },
      ],
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(true)
    expect(data.successful).toEqual(['first@example.com', 'second@example.com'])
    expect(data.failed).toEqual([])
    expect(data.invitations).toHaveLength(2)
    expect(mockCreatePendingInvitation).toHaveBeenCalledTimes(2)
    expect(mockSendInvitationEmail).toHaveBeenCalledTimes(2)
  })

  it('rolls back the unified invitation when email delivery fails', async () => {
    vi.stubEnv('INVITATION_DELIVERY_MODE', 'email')
    mockGetWorkspaceWithOwner.mockResolvedValueOnce({
      id: 'workspace-1',
      name: 'Org Workspace',
      ownerId: 'user-1',
      organizationId: 'org-1',
      workspaceMode: 'organization',
      billedAccountUserId: 'owner-1',
    })
    mockSendInvitationEmail.mockResolvedValueOnce({
      success: false,
      error: 'mailer unavailable',
    })
    mockDbResults.value = [[]]

    const request = createMockRequest('POST', {
      workspaceId: 'workspace-1',
      invitations: [{ email: 'new@example.com', permission: 'read' }],
    })

    const response = await POST(request)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        success: false,
        failed: [{ email: 'new@example.com', error: 'mailer unavailable' }],
      })
    )
    expect(mockCancelPendingInvitation).toHaveBeenCalledWith('inv-1')
  })
})

describe('GET /api/workspaces/invitations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDbResults.value = []
    mockGetSession.mockResolvedValue({
      user: { id: 'owner-1', email: 'owner@test.com', name: 'Owner User' },
    })
    permissionsMockFns.mockGetManageableWorkspaces.mockResolvedValue([
      { id: 'ws-owner', name: 'Owner Workspace', ownerId: 'owner-1', accessType: 'owner' },
    ])
    mockListInvitationsForWorkspaces.mockResolvedValue([])
  })

  it('includes owner-only workspaces when listing invitations', async () => {
    mockDbResults.value = [[{ id: 'ws-owner' }]]
    mockListInvitationsForWorkspaces.mockResolvedValueOnce([
      { id: 'invite-1', workspaceId: 'ws-owner', email: 'user@example.com' },
    ])

    const response = await GET(
      new Request('http://localhost:3000/api/workspaces/invitations') as any
    )

    expect(response.status).toBe(200)
    expect(permissionsMockFns.mockGetManageableWorkspaces).toHaveBeenCalledWith('owner-1')
    expect(mockListInvitationsForWorkspaces).toHaveBeenCalledWith(['ws-owner'])
    await expect(response.json()).resolves.toMatchObject({
      invitations: [{ id: 'invite-1', workspaceId: 'ws-owner' }],
    })
  })

  it('hides invitations for personal workspaces', async () => {
    permissionsMockFns.mockGetManageableWorkspaces.mockResolvedValueOnce([
      { id: 'ws-personal', name: 'Personal Workspace', ownerId: 'owner-1', accessType: 'owner' },
    ])
    mockDbResults.value = [[{ id: 'ws-personal', workspaceMode: 'personal' }]]

    const response = await GET(
      new Request('http://localhost:3000/api/workspaces/invitations') as any
    )

    expect(response.status).toBe(200)
    expect(mockListInvitationsForWorkspaces).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toEqual({ invitations: [] })
  })

  it('does not expose invitations to non-admin workspace members', async () => {
    permissionsMockFns.mockGetManageableWorkspaces.mockResolvedValueOnce([])

    const response = await GET(
      new Request('http://localhost:3000/api/workspaces/invitations') as any
    )

    expect(response.status).toBe(200)
    expect(mockListInvitationsForWorkspaces).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toEqual({ invitations: [] })
  })
})
