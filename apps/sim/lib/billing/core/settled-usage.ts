import { db } from '@sim/db'
import {
  platformCreditLedger as ledger,
  platformCreditWallet as wallet,
  usageLog,
} from '@sim/db/schema'
import { eq, sql } from 'drizzle-orm'
import { CREDIT_MULTIPLIER } from '@/lib/billing/credits/conversion'

/**
 * Read settled media charges alongside metered usage without writing a second charge.
 * The wallet releases any unused reservation via availableDelta on the settle row.
 */
export function combinedUsage() {
  const metered = db
    .select({
      id: usageLog.id,
      userId: usageLog.userId,
      category: sql<string>`${usageLog.category}::text`.as('category'),
      source: sql<string>`${usageLog.source}::text`.as('source'),
      description: usageLog.description,
      metadata: usageLog.metadata,
      cost: usageLog.cost,
      workspaceId: usageLog.workspaceId,
      workflowId: usageLog.workflowId,
      executionId: usageLog.executionId,
      createdAt: usageLog.createdAt,
    })
    .from(usageLog)

  const consumed = sql`(-${ledger.reservedDelta} - ${ledger.availableDelta})`
  const media = db
    .select({
      id: ledger.id,
      userId: wallet.userId,
      category: sql<string>`'fixed'::text`.as('category'),
      source: sql<string>`'media'::text`.as('source'),
      description: sql<string>`concat_ws('/', ${ledger.modelId}, ${ledger.capability})`.as(
        'description'
      ),
      metadata:
        sql<unknown>`jsonb_build_object('credits', ${consumed}, 'model', ${ledger.modelId})`.as(
          'metadata'
        ),
      cost: sql<string>`${consumed}::numeric / ${CREDIT_MULTIPLIER}`.as('cost'),
      workspaceId: ledger.workspaceId,
      workflowId: ledger.workflowId,
      executionId: sql<string | null>`null::text`.as('execution_id'),
      /** Ledger timestamps come from database-local now(). Usage filters use UTC. */
      createdAt:
        sql<Date>`timezone('UTC', ${ledger.createdAt} AT TIME ZONE current_setting('TimeZone'))`.as(
          'created_at'
        ),
    })
    .from(ledger)
    .innerJoin(wallet, eq(wallet.id, ledger.walletId))
    .where(eq(ledger.eventType, 'settle'))

  return metered.unionAll(media).as('combined_usage')
}
