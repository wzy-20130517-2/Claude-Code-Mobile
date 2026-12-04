// Claude Code Mobile - 上下文压缩
export class CompactService {
  constructor({ api, logger }) {
    this.api = api
    this.logger = logger || console
  }

  async compact(messages, options = {}) {
    const { keepLast = 10, summarize = true } = options
    if (messages.length <= keepLast) {
      return { messages, summary: null, compacted: false }
    }
    const toSummarize = messages.slice(0, -keepLast)
    const toKeep = messages.slice(-keepLast)
    if (!summarize) {
      return { messages: toKeep, summary: null, compacted: true }
    }
    this.logger.info(`[Compact] Summarizing ${toSummarize.length} messages`)
    const summary = await this.summarizeMessages(toSummarize)
    return {
      messages: [{ role: 'user', content: `[历史摘要]\n${summary}\n\n[以上是之前对话的摘要，继续当前话题]` }, ...toKeep],
      summary,
      compacted: true,
    }
  }

  async summarizeMessages(messages) {
    const text = messages.map(m => {
      const role = m.role === 'user' ? '用户' : '助手'
      const content = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map(b => b.type === 'text' ? b.text : `[${b.type}]`).join(' ')
          : ''
      return `${role}: ${content}`
    }).join('\n\n').slice(0, 30000)

    try {
      const r = await this.api.createMessage({
        system: '你是对话摘要助手。',
        messages: [{ role: 'user', content: `用中文简洁总结（3-5句话）：\n\n${text}` }],
        maxTokens: 1000,
      })
      return r.choices[0].message.content || '(no summary)'
    } catch {
      return '[摘要失败]'
    }
  }
}
