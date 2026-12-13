import { expect, it, vi } from 'vitest'
import { beginImageTurn, generateTurnImage } from '@/lib/hermes/image-turn'

it('shares concurrent and repeated calls and counts failures toward the stated ceiling', async () => {
  const turn = beginImageTurn('qa', '三个主题各一张，最多共3次')
  const generate = vi.fn().mockResolvedValue({ file: { id: 'img' } })
  const run = (id: string) => generateTurnImage('qa', id, generate)
  try {
    await Promise.all([run('a'), run('a')])
    await run('a')
    generate.mockRejectedValueOnce(new Error('failed'))
    await expect(run('b')).rejects.toThrow('failed')
    await run('b')
    await expect(run('c')).rejects.toThrow('上限')
    expect(generate).toHaveBeenCalledTimes(3)
    expect(turn.summary()).toContain('成功 2 次')
  } finally {
    turn.finish()
  }
  const next = beginImageTurn('qa', '只允许一次')
  try {
    await run('a')
    await expect(run('c')).rejects.toThrow('上限')
    expect(generate).toHaveBeenCalledTimes(4)
  } finally {
    next.finish()
  }
})
