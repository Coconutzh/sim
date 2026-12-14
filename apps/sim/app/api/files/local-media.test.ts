import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createLocalMediaResponse } from './local-media'

it('streams the selected local media bytes and skips non-media', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-media-'))
  try {
    const path = join(dir, 'video.mp4')
    await writeFile(path, '0123456789')
    for (const [range, status, text] of [
      ['bytes=2-4', 206, '234'],
      ['bytes=-2', 206, '89'],
      ['bytes=10-', 416, ''],
      [undefined, 200, '0123456789'],
    ] as const) {
      const res = await createLocalMediaResponse(path, 'video.mp4', range, 'private')
      expect(res?.status).toBe(status)
      expect(res?.headers.get('cache-control')).toBe('private')
      expect(await res?.text()).toBe(text)
    }
    expect(await createLocalMediaResponse(path, 'test.txt')).toBeNull()
  } finally {
    await rm(dir, { recursive: true })
  }
})
