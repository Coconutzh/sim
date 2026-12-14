import { expect, it } from 'vitest'
import { getTitleScale } from './content-node-title-bar'

it('preserves the same label scale across the normal zoom range', () => {
  for (const zoom of [0, 0.95, 1, 1.15]) expect(getTitleScale(zoom)).toBe(1)
})

it('keeps labels readable at both extremes without unbounded resizing', () => {
  expect(getTitleScale(0.1)).toBe(2.25)
  expect(getTitleScale(0.6) * 0.6 * 13).toBeCloseTo(12)
  expect(getTitleScale(1.6) * 1.6 * 13).toBeCloseTo(16)
  expect(getTitleScale(4)).toBe(0.5)
})
