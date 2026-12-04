// Claude Code Mobile - 自动上下文压缩
import { CompactService } from './compact.mjs'

const TOKEN_LIMIT = 32000
const MESSAGE_LIMIT = 30

export function shouldCompact(messages, tokenUsage) {
  const totalTokens = tokenUsage.input + tokenUsage.output
  if (totalTokens > TOKEN_LIMIT) return true
  if (messages.length > MESSAGE_LIMIT) return true
  return false
}

export async function autoCompact(agent, compactService) {
  const history = agent.getHistory()
  const usage = agent.getTokenUsage()
  if (!shouldCompact(history, usage)) return false

  const before = history.length
  const result = await compactService.compact(history)
  agent.setHistory(result.messages)
  console.log(`\n\x1b[2m[自动压缩: ${before} → ${result.messages.length} 条]\x1b[0m`)
  return true
}
