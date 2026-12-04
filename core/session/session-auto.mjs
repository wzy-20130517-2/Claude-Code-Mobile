// Claude Code Mobile - 自动会话管理
import { SessionStore } from './persistence.mjs'

// 默认自动保存间隔——导出供系统提示词引用，避免文档与实现漂移
export const DEFAULT_AUTOSAVE_INTERVAL_MS = 30000

export function setupAutoSession(agent, getSessionId, sessionStore, options = {}) {
  const saveInterval = options.saveInterval || DEFAULT_AUTOSAVE_INTERVAL_MS
  const getTitle = options.getTitle || (() => null)
  const getMetadata = options.getMetadata || (() => ({}))

  /** 只算元数据（不含 messages）—— 定时器和高频路径都用它，避免序列化整份历史。 */
  const buildMeta = () => ({
    title: getTitle(),
    savedAt: new Date().toISOString(),
    tokenUsage: agent.getTokenUsage(),
    // 同 index.mjs：存 API 真值，重启后免估算
    lastPromptTokens: agent.getLastPromptTokens?.() || 0,
    ...getMetadata(),
  })

  /** 全量快照（只在真正需要重写整个文件时用）。 */
  const buildData = () => ({
    sessionId: typeof getSessionId === 'function' ? getSessionId() : getSessionId,
    ...buildMeta(),
    messages: agent.getHistory(),
  })

  /**
   * 定时器做的事：**只更新元数据行，不重写消息流**。
   *
   * 【为什么改了】旧实现每 30 秒 JSON.stringify 整份历史再覆盖写。
   * 600 条会话一次要 238ms —— 定时器卡顿、且写放大严重。
   * 现在消息由 onMessageAppended 逐条追加（0.16ms/条），
   * 定时器只负责把 title / token 用量 / 开关状态刷进首行。
   *
   * 文件还不存在（这个会话一条消息都还没有）就跳过后台写 ——
   * 等第一条消息的 append 会自己建文件。
   */
  const persist = () => {
    try {
      const sid = typeof getSessionId === 'function' ? getSessionId() : getSessionId
      if (!sid) return
      if (!sessionStore.updateMeta(sid, buildMeta())) {
        // 文件不存在：如果已经有历史就建一次，否则跳过
        if (agent.getHistory().length > 0) sessionStore.save(sid, buildData())
      }
    } catch {}
  }

  // 自动保存定时器：只刷元数据（消息已由 append 逐条落盘）
  const timer = setInterval(persist, saveInterval)

  /**
   * 退出时的兜底保存 —— **这一次是全量的**。
   *
   * 为什么不像定时器那样只刷元数据：退出是最后一次机会，
   * 万一 append 因为某种原因漏了（磁盘满、权限抖动），这里能补上。
   * 而且退出只发生一次，238ms 的代价可以接受（用户已经按了退出）。
   *
   * 用 tryResume 之外的另一条路：直接 save，因为这里要的是
   * 「磁盘上最终有一份完整历史」，不是「更新元数据」。
   */
  const saveNow = () => {
    clearInterval(timer)
    try {
      const data = buildData()
      if (Array.isArray(data.messages) && data.messages.length > 0) {
        sessionStore.save(data.sessionId, data)
      } else {
        persist()
      }
    } catch {}
  }

  // 只在 exit 时保存，不单独处理 SIGINT/SIGTERM
  // pty.mjs 的 exit 监听先触发 killAllChildren，然后这里再保存
  process.on('exit', saveNow)

  // 恢复上次会话
  // 【bug 修复 2026-09-04】原来 `messages.length === 0` 直接 return null，
  // 导致 /clear 之后重启会话 ID 漂移：/clear 存盘时 messages 是空数组，
  // 重启时这里判定「没有可恢复会话」→ index.mjs 恢复 sessionId 的分支不执行
  // → 沿用启动时 randomUUID() 的新 ID，用户看到「clear 竟然开了新对话」。
  // 现在把「恢复会话指针」和「恢复历史内容」拆开：只要文件能解析就恢复指针，
  // 历史为空时单纯不 setHistory（agent 本来就是空的，无需操作）。
  function tryResume() {
    const latest = sessionStore.latest()
    if (!latest) return null
    const data = sessionStore.load(latest)
    if (!data) return null
    const msgs = Array.isArray(data.messages) ? data.messages : []
    if (msgs.length > 0) agent.setHistory(msgs)
    // 返回 sessionId 让调用方可以恢复原会话指针，避免重启后 sessionId 漂移
    // messages 一律给数组，调用方直接读 .length 不会炸
    return { ...data, messages: msgs, sessionId: latest, empty: msgs.length === 0 }
  }

  return { cleanup: saveNow, tryResume, timer }
}
