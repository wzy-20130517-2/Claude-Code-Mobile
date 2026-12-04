// Claude Code Mobile - Agent v4（5次重试 + 修复terminated）
export class Agent {
  constructor({ api, systemPrompt, tools, maxTurns = 100, onText, onToolUse, onToolResult, onError, onPermissionRequest, onTodoUpdate, logger }) {
    this.api = api
    this.systemPrompt = systemPrompt
    this.tools = tools
    this.maxTurns = maxTurns
    this.onText = onText || (() => {})
    this.onToolUse = onToolUse || (() => {})
    this.onToolResult = onToolResult || (() => {})
    this.onError = onError || (() => {})
    this.onPermissionRequest = onPermissionRequest || (async () => true)
    this.onTodoUpdate = onTodoUpdate || (() => {})
    this.logger = logger || console
    this.messages = []
    this.turnCount = 0
    this.tokenUsage = { input: 0, output: 0, cacheRead: 0 }
    this._lastUsedStream = false
    this._aborted = false
  }

  abort() { this._aborted = true }

  async run(initialMessage, { signal } = {}) {
    this.messages.push({ role: 'user', content: initialMessage })
    this.turnCount = 0
    this._aborted = false

    while (this.turnCount < this.maxTurns) {
      if (this._aborted || (signal && signal.aborted)) {
        this._aborted = false
        throw new Error('Interrupted')
      }
      this.turnCount++

      // 每轮最多重试5次
      let response = null
      let lastError = null
      for (let retry = 0; retry < 5; retry++) {
        if (this._aborted || (signal && signal.aborted)) {
          this._aborted = false
          throw new Error('Interrupted')
        }
        try {
          if (this.api.createMessageStream) {
            response = await this.streamAndCollect({ signal })
            this._lastUsedStream = true
            if (!response || !response.choices || !response.choices[0]) throw new Error('Empty response')
          } else {
            this._lastUsedStream = false
            response = await this.api.createMessage({
              system: this.systemPrompt,
              messages: this.messages,
              tools: this.tools.map(t => t.toSchema()),
            })
          }
          lastError = null
          break  // 成功，跳出重试
        } catch (e) {
          lastError = e
          if (e.message === 'Interrupted') throw e
          if (!this.shouldRetry(e) && retry >= 4) {
            // 非重试类错误或已达最大重试次数
            break
          }
          // 重试前等待
          await new Promise(r => setTimeout(r, 1000 * (retry + 1)))
        }
      }

      if (lastError && !response) {
        if (lastError.message === 'Interrupted') throw lastError
        this.onError(lastError)
        throw lastError
      }

      if (response.usage) {
        this.tokenUsage.input += response.usage.prompt_tokens || 0
        this.tokenUsage.output += response.usage.completion_tokens || 0
      }

      const am = this.parseResponse(response)
      this.messages.push({ role: 'assistant', content: am.content })

      if (!this._lastUsedStream) {
        for (const b of am.content) {
          if (b.type === 'text') this.onText(b.text)
          else if (b.type === 'tool_use') this.onToolUse(b)
        }
      } else {
        for (const b of am.content) {
          if (b.type === 'tool_use') this.onToolUse(b)
        }
      }

      const tools = am.content.filter(b => b.type === 'tool_use')
      const todoTool = tools.find(b => b.name === 'TodoWrite')
      if (todoTool) this.onTodoUpdate(todoTool.input.todos || [])

      if (tools.length === 0) {
        return am.content.find(b => b.type === 'text')?.text || ''
      }

      const results = await Promise.all(tools.map(async (block) => {
        if (this._aborted) throw new Error('Interrupted')
        const tool = this.tools.find(t => t.name === block.name)
        if (!tool) {
          return { type: 'tool_result', tool_use_id: block.id, content: `Tool "${block.name}" not found`, is_error: true }
        }
        const allowed = await this.onPermissionRequest(tool, block.input)
        if (!allowed) {
          return { type: 'tool_result', tool_use_id: block.id, content: 'Denied', is_error: true }
        }
        const timeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Tool timeout (30s)')), 30000)
        )
        try {
          const result = await Promise.race([tool.execute(block.input), timeout])
          this.onToolResult(tool, block, result)
          const resultStr = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
          return { type: 'tool_result', tool_use_id: block.id, content: resultStr }
        } catch (e) {
          return { type: 'tool_result', tool_use_id: block.id, content: `Error: ${e.message}`, is_error: true }
        }
      }))

      this.messages.push({ role: 'user', content: results })
    }

    throw new Error('Max turns exceeded')
  }

  async streamAndCollect({ signal } = {}) {
    const stream = this.api.createMessageStream({
      system: this.systemPrompt,
      messages: this.messages,
      tools: this.tools.map(t => t.toSchema()),
    })
    let content = ''
    let tcs = []
    for await (const e of stream) {
      if (signal && signal.aborted) throw new Error('Interrupted')
      if (e.type === 'text') { this.onText(e.text); content += e.text }
      else if (e.type === 'tool_call_delta') {
        if (!tcs[e.index]) tcs[e.index] = { id: e.id, name: e.name, arguments: '' }
        if (e.id) tcs[e.index].id = e.id
        if (e.name) tcs[e.index].name = e.name
        if (e.arguments) tcs[e.index].arguments += e.arguments
      }
    }
    return {
      choices: [{
        message: {
          content: content || null,
          tool_calls: tcs.filter(Boolean).map(tc => ({
            id: tc.id, type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        },
      }],
    }
  }

  parseResponse(r) {
    const m = r.choices[0].message
    const c = []
    if (m.content) c.push({ type: 'text', text: m.content })
    if (m.tool_calls) {
      for (const tc of m.tool_calls) {
        c.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input: JSON.parse(tc.function.arguments || '{}'),
        })
      }
    }
    return { content: c }
  }

  shouldRetry(e) {
    const msg = e.message || e.toString() || ''
    return /timeout|ETIMEDOUT|429|5\d\d|network|terminated|abort/i.test(msg)
  }

  addUserMessage(t) { this.messages.push({ role: 'user', content: t }) }
  clear() { this.messages = []; this.turnCount = 0 }
  getHistory() { return this.messages }
  setHistory(m) { this.messages = m }
  getTokenUsage() { return this.tokenUsage }
}
