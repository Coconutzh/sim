/** @vitest-environment node */
import { describe, expect, it } from 'vitest'
import { resolveContentEdit } from './content-edit'

describe('concurrent canvas text', () => {
  const base = '<p>原稿</p>'
  it.each([
    ['A', 'B'],
    ['B', 'A'],
  ])('retains both appends in order %s %s', (a, b) => {
    const incoming = '<p>原稿 ' + b + '</p>'
    const edit = resolveContentEdit(base, '<p>原稿 ' + a + '</p>', incoming)
    expect(edit).toEqual({ value: '<p>原稿 ' + a + ' ' + b + '</p>', merge: 'append' })
    expect(resolveContentEdit(base, edit.value, incoming).value).toBe(edit.value)
  })
  it('preserves distinct operations even when one append ends in the other', () => {
    expect(resolveContentEdit(base, '<p>原稿 HAPPY DAY</p>', '<p>原稿 DAY</p>', true).value).toBe(
      '<p>原稿 HAPPY DAY DAY</p>'
    )
  })
  it('preserves both versions if a replacement or rich markup conflicts', () => {
    const a = '<p>甲</p>'
    const b = '<p><strong>乙</strong></p>'
    const result = resolveContentEdit(base, a, b)
    expect(result.merge).toBe('conflict')
    expect(result.value).toBe(a + '<p>【并发修改，待核对】</p>' + b)
    expect(resolveContentEdit(base, result.value, b).value).toBe(result.value)
  })
  it('allows ordinary replacement, replay, stale no-op and existing clients', () => {
    expect(resolveContentEdit('<p></p>', null, '<p>first</p>').value).toBe('<p>first</p>')
    expect(resolveContentEdit(base, base, 'new').value).toBe('new')
    expect(resolveContentEdit(base, 'new', 'new').value).toBe('new')
    expect(resolveContentEdit(base, 'new', base).value).toBe('new')
    expect(resolveContentEdit(undefined, 'old', 'new').value).toBe('new')
  })
})
