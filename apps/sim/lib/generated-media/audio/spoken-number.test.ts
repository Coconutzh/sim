import { expect, it } from 'vitest'
import { spokenChineseScript } from '@/lib/generated-media/audio/spoken-number'

it('reads dates, offers and durations without changing product IDs', () => {
  expect(spokenChineseScript('Watch X299，续航 5 天！12 月 18 日，限时 299 元。')).toBe(
    'Watch X299，续航 五天！十二月十八日，限时 二百九十九元。'
  )
  expect(spokenChineseScript('2026年10月1日 1008元 19.90元 0元 X20 12:59')).toBe(
    '二零二六年十月一日 一千零八元 十九点九零元 零元 X20 12:59'
  )
})
