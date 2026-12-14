import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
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
    // A seek can cancel the response while disk I/O is still in flight.
    // Pull one chunk at a time and never enqueue into a cancelled stream.
    const source = createReadStream(path, { start, end, signal })
    const chunks = source[Symbol.asyncIterator]()
    let cancelled = false
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await chunks.next()
          if (cancelled) return
          if (next.done) controller.close()
          else controller.enqueue(next.value)
        } catch (error) {
          if (!cancelled) controller.error(error)
        }
      },
      cancel() {
        cancelled = true
        source.destroy()
      },
    })
  })
}
