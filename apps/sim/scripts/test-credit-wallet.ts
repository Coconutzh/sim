// Run with Bun against a disposable local PostgreSQL database only.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { db, platformCreditLedger, platformCreditWallet, user, workspace } from '@sim/db'
import { eq } from 'drizzle-orm'
import {
  adjustCredits,
  getCreditWallet,
  getReservedCreditsForOperation,
  InsufficientCreditsError,
  releaseCredits,
  reserveCredits,
  settleCredits,
} from '../lib/credits/wallet'

async function testWallet() {
  const url = new URL(process.env.DATABASE_URL ?? '')
  assert(
    process.env.SIM_DISPOSABLE_DB === 'yes' && ['127.0.0.1', 'localhost'].includes(url.hostname),
    'Set SIM_DISPOSABLE_DB=yes only on an isolated test database'
  )
  const userId = randomUUID()
  const workspaceId = randomUUID()
  const operation = () => ({
    userId,
    workspaceId,
    operationId: randomUUID(),
    capability: 'presentation' as const,
    modelId: 'gpt-image-2',
    credits: 10,
  })
  const adjust = (amount: number) =>
    adjustCredits({ actorUserId: userId, userId, amount, reason: 'test' })
  const check = async (available: number, reserved: number, consumed: number) => {
    const wallet = await getCreditWallet(userId)
    assert.deepEqual(wallet, {
      availableCredits: available,
      reservedCredits: reserved,
      totalConsumedCredits: consumed,
      isUnlimited: false,
    })
    const rows = await db
      .select({ entry: platformCreditLedger })
      .from(platformCreditLedger)
      .innerJoin(platformCreditWallet, eq(platformCreditWallet.id, platformCreditLedger.walletId))
      .where(eq(platformCreditWallet.userId, userId))
    assert.equal(
      rows.reduce((n, r) => n + r.entry.availableDelta, 0),
      available
    )
    assert.equal(
      rows.reduce((n, r) => n + r.entry.reservedDelta, 0),
      reserved
    )
  }
  await db.insert(user).values({
    id: userId,
    email: `${userId}@example.invalid`,
    name: 'Wallet test',
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  try {
    await db
      .insert(workspace)
      .values({ id: workspaceId, name: 'test', ownerId: userId, billedAccountUserId: userId })
    await adjust(10)
    const ops = Array.from({ length: 10 }, operation)
    const results = await Promise.allSettled(ops.map(reserveCredits))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
    for (const result of results)
      if (result.status === 'rejected') assert(result.reason instanceof InsufficientCreditsError)
    const op = ops[results.findIndex((r) => r.status === 'fulfilled')]
    await check(0, 10, 0)
    await Promise.all(ops.map(() => reserveCredits(op)))
    await check(0, 10, 0)
    await Promise.all(ops.map((_, i) => (i % 2 ? settleCredits(op) : releaseCredits(op))))
    const spent = (await getCreditWallet(userId)).totalConsumedCredits
    assert([0, 10].includes(spent))
    await check(10 - spent, 0, spent)
    assert.equal(await getReservedCreditsForOperation(op.operationId, userId, workspaceId), 0)
    await adjust(20)
    await assert.rejects(reserveCredits({ ...operation(), credits: -1 }))
    await assert.rejects(
      reserveCredits({ ...operation(), workspaceId: randomUUID() }),
      /foreign key|insert into/i
    )
    await check(30 - spent, 0, spent)
    const p = operation()
    await Promise.all(ops.map(() => reserveCredits(p)))
    await check(20 - spent, 10, spent)
    await assert.rejects(settleCredits({ ...p, consumedCredits: 100 }), InsufficientCreditsError)
    await Promise.all(ops.map(() => settleCredits({ ...p, consumedCredits: 6 })))
    await releaseCredits(p)
    await check(24 - spent, 0, spent + 6)
    const q = operation()
    await reserveCredits(q)
    await Promise.all(ops.map(() => releaseCredits(q)))
    await check(24 - spent, 0, spent + 6)
    await adjust(-100)
    await check(0, 0, spent + 6)
  } finally {
    await db.delete(workspace).where(eq(workspace.id, workspaceId))
    await db.delete(user).where(eq(user.id, userId))
  }
}
await testWallet()
console.log('PASS wallet concurrency and rollback')
