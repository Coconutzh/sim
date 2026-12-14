/** Merge simple text appends without splicing HTML tags or attributes. */
export function resolveContentEdit(
  base: unknown,
  stored: unknown,
  incoming: unknown,
  hasReceipt = false
) {
  const current = stored ?? ''
  if (
    base === undefined ||
    typeof incoming !== 'string' ||
    typeof current !== 'string' ||
    current === (base ?? '') ||
    (base === '<p></p>' && current === '') ||
    current === incoming
  ) {
    return { value: incoming }
  }

  if (incoming === base) return { value: current }
  if (typeof base === 'string') {
    const tail = base.match(/(?:<\/[a-zA-Z0-9]+>)+$/)?.[0] ?? ''
    const prefix = base.slice(0, base.length - tail.length)
    const addition = (html: string) => {
      if (!html.startsWith(prefix) || !html.endsWith(tail)) return null
      const delta = html.slice(prefix.length, html.length - tail.length)
      return delta && !/[<>]/.test(delta) ? delta : null
    }
    const a = addition(current)
    const b = addition(incoming)
    if (a && b) {
      if (!hasReceipt && a.endsWith(b)) return { value: current }
      return { value: prefix + a + b + tail, merge: 'append' }
    }
  }

  const other = '<p>【并发修改，待核对】</p>' + incoming
  if (current.endsWith(other)) return { value: current }
  return { value: current + other, merge: 'conflict' }
}
