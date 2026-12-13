import type { generateWorkspaceImageFromPrompt } from '@/lib/generated-media/image/image-generation-service'

type Output = Awaited<ReturnType<typeof generateWorkspaceImageFromPrompt>>
type Turn = {
  attempts: number
  completed: number
  reused: number
  blocked: number
  limit?: number
  jobs: Map<string, Promise<Output>>
}

/** Both the chat route and internal tool callbacks run in the same SIM server. */
const shared = globalThis as typeof globalThis & { simImageTurns?: Map<string, Turn> }
const turns = (shared.simImageTurns ??= new Map<string, Turn>())

export function imageTurnKey(userId: string, workflowId: string, traceId: string) {
  return JSON.stringify([userId, workflowId, traceId])
}

export function beginImageTurn(key: string, message: string) {
  const match = message.match(
    /(?:最多|至多|上限|不超过|仅允许|只允许|最多允许)\s*(?:共|为|是|生成|出图|调用|执行|累计|总共)*\s*([0-9]+|[一二两三四五六七八九十])\s*(?:次|张|幅)/
  )
  const number = match?.[1].replace('两', '二')
  const limit =
    number === undefined
      ? undefined
      : /^\d+$/.test(number)
        ? Number(number)
        : '零一二三四五六七八九十'.indexOf(number)
  const turn: Turn = { attempts: 0, completed: 0, reused: 0, blocked: 0, limit, jobs: new Map() }
  if (turns.has(key)) throw new Error('本轮画布请求正在执行，请等待原任务完成。')
  turns.set(key, turn)
  return {
    summary: () =>
      turn.attempts || turn.blocked
        ? `图片工具实测记录：提交 ${turn.attempts} 次，成功 ${turn.completed} 次，复用 ${turn.reused} 次，拦截超限 ${turn.blocked} 次。`
        : '',
    finish: () => {
      turns.delete(key)
    },
  }
}

/** Cache the file before canvas writeback so a retry can repair the node without purchasing another image. */
export async function generateTurnImage(
  key: string,
  nodeId: string,
  generate: () => Promise<Output>
): Promise<Output> {
  const turn = turns.get(key)
  if (!turn) return generate()
  const previous = turn.jobs.get(nodeId)
  if (previous) {
    turn.reused++
    return previous
  }
  if (turn.limit !== undefined && turn.attempts >= turn.limit) {
    turn.blocked++
    throw new Error('已达到本轮图片生成次数上限，请停止重试并汇报未完成的节点。')
  }
  turn.attempts++
  const job = Promise.resolve().then(generate)
  turn.jobs.set(nodeId, job)
  try {
    const result = await job
    turn.completed++
    return result
  } catch (error) {
    turn.jobs.delete(nodeId)
    throw error
  }
}
