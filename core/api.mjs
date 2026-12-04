// Claude Code Mobile - API 客户端（OpenAI 兼容）
export class ApiClient {
  constructor({ baseUrl, apiKey, model, fetch: customFetch, timeout = 60000, maxRetries = 3 }) {
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.apiKey = apiKey
    this.model = model
    this.fetch = customFetch || globalThis.fetch
    this.timeout = timeout
    this.maxRetries = maxRetries
  }

  async createMessage({ system, messages, tools, maxTokens = 8192, temperature = 1 }) {
    const body = this.buildRequestBody({ system, messages, tools, maxTokens, temperature, stream: false })
    const response = await this.request(body, false)
    return await response.json()
  }

  async *createMessageStream({ system, messages, tools, maxTokens = 8192, temperature = 1 }) {
    const body = this.buildRequestBody({ system, messages, tools, maxTokens, temperature, stream: true })
    const response = await this.request(body, true)
    yield* this.parseStreamResponse(response)
  }

  buildRequestBody({ system, messages, tools, maxTokens, temperature, stream }) {
    const openaiMessages = []
    if (system) openaiMessages.push({ role: 'system', content: system })
    for (const msg of messages) {
      if (typeof msg.content === 'string') {
        openaiMessages.push({ role: msg.role, content: msg.content })
      } else if (Array.isArray(msg.content)) {
        this.convertContentBlocks(msg, openaiMessages)
      }
    }
    const body = { model: this.model, messages: openaiMessages, max_tokens: maxTokens, temperature, stream }
    if (tools && tools.length > 0) {
      body.tools = tools.map(t => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.input_schema },
      }))
    }
    return body
  }

  convertContentBlocks(msg, openaiMessages) {
    const blocks = msg.content
    const textParts = [], toolCalls = [], toolResults = []
    for (const block of blocks) {
      if (block.type === 'text') textParts.push(block.text)
      else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input || {}) } })
      } else if (block.type === 'tool_result') {
        toolResults.push({ tool_call_id: block.tool_use_id, content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content) })
      }
    }
    if (msg.role === 'assistant') {
      const om = { role: 'assistant' }
      if (textParts.length > 0) om.content = textParts.join('\n')
      if (toolCalls.length > 0) om.tool_calls = toolCalls
      openaiMessages.push(om)
    } else if (msg.role === 'user') {
      for (const tr of toolResults) openaiMessages.push({ role: 'tool', tool_call_id: tr.tool_call_id, content: tr.content })
      if (textParts.length > 0) openaiMessages.push({ role: 'user', content: textParts.join('\n') })
    }
  }

  async request(body, stream) {
    const url = `${this.baseUrl}/chat/completions`
    let lastError
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), this.timeout)
        const response = await this.fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.apiKey}` },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        clearTimeout(timer)
        if (!response.ok) {
          const errorBody = await response.text()
          throw new Error(`HTTP ${response.status}: ${errorBody.slice(0, 500)}`)
        }
        return response
      } catch (e) {
        lastError = e
        if (e.name === 'AbortError') throw new Error(`Request timeout after ${this.timeout}ms`)
        if (attempt < this.maxRetries - 1) await new Promise(r => setTimeout(r, 1000 * (attempt + 1)))
      }
    }
    throw lastError
  }

  async *parseStreamResponse(response) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed || !trimmed.startsWith('data:')) continue
          const data = trimmed.slice(5).trim()
          if (data === '[DONE]') return
          try { const chunk = JSON.parse(data); yield* this.parseStreamChunk(chunk) } catch (e) {}
        }
      }
    } finally { reader.releaseLock() }
  }

  *parseStreamChunk(chunk) {
    const choice = chunk.choices?.[0]; if (!choice) return
    const delta = choice.delta || {}
    if (delta.content) yield { type: 'text', text: delta.content }
    if (delta.tool_calls) for (const tc of delta.tool_calls) yield { type: 'tool_call_delta', index: tc.index, id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments }
    if (choice.finish_reason) yield { type: 'done', reason: choice.finish_reason }
  }

  async testConnection() {
    try {
      const r = await this.createMessage({ system: 'You are a helpful assistant.', messages: [{ role: 'user', content: 'Say OK' }], maxTokens: 10 })
      return { ok: true, response: r }
    } catch (e) { return { ok: false, error: e.message } }
  }
}
