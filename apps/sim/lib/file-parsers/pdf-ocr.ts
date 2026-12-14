import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const MAX_SCAN_PAGES = 12
const TIME_LIMIT_MS = 45000
let activeScans = 0

/** Run local OCR only on pages with no text layer, preserving page order and native text. */
export async function recognizeScannedPages(pdf: Buffer, pages: string[]) {
  const missing = pages.flatMap((text, index) => (text.trim() ? [] : [index]))
  const recognized: number[] = []
  if (!missing.length) return { recognized, warning: undefined }
  if (activeScans >= 2 || pdf.length > 40 * 1024 * 1024) {
    return { recognized, warning: 'OCR 繁忙或文件超过 40 MB，部分页面未识别。' }
  }
  const deadline = Date.now() + TIME_LIMIT_MS
  const options = () => ({
    timeout: Math.max(1, Math.min(12000, deadline - Date.now())),
    maxBuffer: 1024 * 1024,
    env: {
      NODE_ENV: process.env.NODE_ENV,
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      TESSDATA_PREFIX: process.env.TESSDATA_PREFIX,
      OMP_THREAD_LIMIT: '1',
    },
  })
  let dir: string | undefined
  activeScans++
  try {
    dir = await mkdtemp(join(tmpdir(), 'sim-pdf-ocr-'))
    const input = join(dir, 'document.pdf')
    await writeFile(input, pdf, { mode: 0o600 })
    for (const index of missing.slice(0, MAX_SCAN_PAGES)) {
      if (Date.now() >= deadline) break
      const page = String(index + 1)
      const output = join(dir, page)
      try {
        await execute(
          'pdftoppm',
          ['-f', page, '-l', page, '-singlefile', '-scale-to', '2400', '-png', input, output],
          options()
        )
        if (Date.now() >= deadline) break
        const { stdout } = await execute(
          'tesseract',
          [output + '.png', 'stdout', '-l', 'chi_sim+eng'],
          options()
        )
        if (stdout.trim()) {
          pages[index] = stdout.trim()
          recognized.push(index + 1)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
      }
    }
  } catch {
    return { recognized, warning: '无法准备本地 OCR，已保留 PDF 原有文字。' }
  } finally {
    activeScans--
    if (dir) await rm(dir, { recursive: true, force: true })
  }
  const remaining = missing.length - recognized.length
  return {
    recognized,
    warning: remaining
      ? `有 ${remaining} 页未提取到文字，请检查空白页、扫描质量或本地 OCR 环境。每份最多识别 ${MAX_SCAN_PAGES} 页。`
      : undefined,
  }
}
