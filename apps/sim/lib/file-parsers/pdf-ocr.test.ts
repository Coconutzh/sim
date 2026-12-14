/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { recognizeScannedPages } from '@/lib/file-parsers/pdf-ocr'

const { command } = vi.hoisted(() => ({ command: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: command }))

describe('local PDF OCR', () => {
  beforeEach(() => {
    command.mockReset().mockImplementation((tool, _args, _options, done) => {
      done(null, { stdout: tool === 'tesseract' ? ' 扫描文字 \n' : '' })
    })
  })

  it('leaves text PDFs untouched', async () => {
    const pages = ['原文']
    expect(await recognizeScannedPages(Buffer.alloc(0), pages)).toEqual({ recognized: [] })
    expect(command).not.toHaveBeenCalled()
  })

  it('renders only empty pages, in order', async () => {
    const pages = ['原文', ' ', '末页']
    const result = await recognizeScannedPages(Buffer.from('pdf'), pages)
    expect(pages).toEqual(['原文', '扫描文字', '末页'])
    expect(result.recognized).toEqual([2])
    expect(command.mock.calls[0][1].slice(0, 4)).toEqual(['-f', '2', '-l', '2'])
    expect(command).toHaveBeenCalledTimes(2)
  })

  it('preserves native text when OCR is not installed', async () => {
    command.mockImplementationOnce((_tool, _args, _options, done) => done({ code: 'ENOENT' }))
    const pages = ['原文', '', '']
    expect((await recognizeScannedPages(Buffer.from('pdf'), pages)).warning).toContain('2 页')
    expect(pages).toEqual(['原文', '', ''])
    expect(command).toHaveBeenCalledTimes(1)
  })

  it('limits work and flags incomplete extraction', async () => {
    const pages = Array(15).fill('')
    const result = await recognizeScannedPages(Buffer.from('pdf'), pages)
    expect(result.recognized).toHaveLength(12)
    expect(result.warning).toContain('3 页')
  })
})
