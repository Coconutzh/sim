const digits = '零一二三四五六七八九'

function readDigits(value: string) {
  return Array.from(value, (n) => digits[Number(n)]).join('')
}

function readNumber(value: string) {
  const [whole, decimal] = value.split('.')
  let word = ''
  let zero = false
  for (let i = 0; i < whole.length; i++) {
    const n = Number(whole[i])
    const place = whole.length - i - 1
    if (!n) {
      if (word) zero = true
      continue
    }
    if (zero) word += '零'
    zero = false
    if (!(place === 1 && !word && n === 1)) word += digits[n]
    word += ['', '十', '百', '千'][place]
  }
  return (word || '零') + (decimal ? '点' + readDigits(decimal) : '')
}

/** Expand Chinese speech units in the provider payload, leaving the user's script intact. */
export function spokenChineseScript(text: string) {
  return text
    .replace(/(\d)\s*月\s+(?=\d{1,2}\s*日)/g, '$1月')
    .replace(/(?<![\w.])(\d{4})\s*年/g, (_, year: string) => readDigits(year) + '年')
    .replace(
      /(?<![\w.,])(\d{1,4}(?:\.\d+)?)\s*(元|块钱|月|日|天|小时|分钟|秒|折|岁|次|件|步)/g,
      (_, n: string, unit: string) => readNumber(n) + unit
    )
}
