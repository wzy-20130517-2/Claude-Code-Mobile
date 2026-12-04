// Claude Code Mobile - 额外工具
import { Tool } from './tools.mjs'

export class TodoWriteTool extends Tool {
  constructor() {
    super({ name: 'TodoWrite', description: '更新待办清单',
      input_schema: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending','in_progress','completed'] } }, required: ['content','status'] } } }, required: ['todos'] } })
  }
  async execute(input) {
    return (input.todos || []).map((t,i) => { const icon = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '→' : '○'; return `${icon} ${t.content}` }).join('\n')
  }
}

export class WebFetchTool extends Tool {
  constructor() {
    super({ name: 'WebFetch', description: '抓取网页内容',
      input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } })
  }
  async execute(input) {
    try {
      const resp = await fetch(input.url, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android) Claude-Code-Mobile/1.0' } })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const text = (await resp.text()).replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim().slice(0,15000)
      return `URL: ${input.url}\n\n${text}`
    } catch(e) { throw new Error(`Fetch failed: ${e.message}`) }
  }
}

export class AskUserSimpleTool extends Tool {
  constructor(onAsk) {
    super({ name: 'AskUserQuestion', description: '向用户问一个简短问题',
      input_schema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } })
    this.onAsk = onAsk
  }
  async execute(input) { const a = await this.onAsk({question:input.question}); return a || '(no answer)' }
}
