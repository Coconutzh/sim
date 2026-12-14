import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { buildFileResponse, getContentType, inlineMedia } from './utils'

export async function createLocalMediaResponse(
  path: string,
  filename: string,
  range?: string | null,
  cacheControl?: string,
  signal?: AbortSignal
) {
  const contentType = getContentType(filename)
  if (!inlineMedia.has(contentType)) return null
  const { size } = await stat(path)
  return buildFileResponse({ filename, contentType, range, cacheControl }, size, (start, end) => {
    // The web adapter counts chunks by default. Bound its queue for slow clients.
    return Readable.toWeb(createReadStream(path, { start, end, signal }), {
      strategy: { highWaterMark: 1 },
    }) as ReadableStream<Uint8Array>
  })
}
