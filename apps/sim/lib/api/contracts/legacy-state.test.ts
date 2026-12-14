import { expect, it } from 'vitest'
import { workflowStateSchema } from './workflows'

it('reads null legacy descriptions without dropping state', () => {
  const state = { blocks: {}, edges: [], metadata: { name: 'legacy', description: null } }
  expect(workflowStateSchema.parse(state).metadata?.description).toBe('')
})
