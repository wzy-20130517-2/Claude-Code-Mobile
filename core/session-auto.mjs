// Claude Code Mobile - 自动会话管理
import { SessionStore } from './persistence.mjs'

export function setupAutoSession(agent, sessionId, sessionStore, options = {}) {
  const saveInterval = options.saveInterval || 30000  // 30秒自动保存

  // 自动保存定时器
  const timer = setInterval(() => {
    try {
      sessionStore.save(sessionId, {
        sessionId,
        savedAt: new Date().toISOString(),
        messages: agent.getHistory(),
        tokenUsage: agent.getTokenUsage(),
      })
    } catch {}
  }, saveInterval)

  // 退出时保存
  const cleanup = () => {
    clearInterval(timer)
    try {
      sessionStore.save(sessionId, {
        sessionId,
        savedAt: new Date().toISOString(),
        messages: agent.getHistory(),
        tokenUsage: agent.getTokenUsage(),
      })
    } catch {}
  }

  process.on('exit', cleanup)
  process.on('SIGINT', cleanup)
  process.on('SIGTERM', cleanup)

  // 恢复上次会话
  function tryResume() {
    const latest = sessionStore.latest()
    if (!latest) return null
    const data = sessionStore.load(latest)
    if (!data || !data.messages || data.messages.length === 0) return null
    agent.setHistory(data.messages)
    return data
  }

  return { cleanup, tryResume, timer }
}
