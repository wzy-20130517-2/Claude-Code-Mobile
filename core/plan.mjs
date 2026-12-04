// Claude Code Mobile - 计划模式 + 子 Agent + HTTP + 多模型
import { Tool } from './tools.mjs'

export class PlanMode {
  constructor() { this.enabled = false }
  enable() { this.enabled = true; return '进入计划模式' }
  disable() { this.enabled = false; return '退出计划模式' }
  toggle() { return this.enabled ? this.disable() : this.enable() }
  getSystemPromptAddition() { return this.enabled ? '\n\n# 计划模式已启用\n你需要先给出一个执行计划（步骤列表），不要执行任何工具。\n等用户批准后再开始执行。\n' : '' }
}
export class EnterPlanModeTool extends Tool {
  constructor(onEnter) { super({ name:'EnterPlanMode', description:'进入计划模式', input_schema:{ type:'object', properties:{} } }); this.onEnter=onEnter }
  async execute() { this.onEnter(); return '已进入计划模式' }
}
export class ExitPlanModeTool extends Tool {
  constructor(onExit) { super({ name:'ExitPlanMode', description:'退出计划模式', input_schema:{ type:'object', properties:{ execute_immediately:{ type:'boolean' } } } }); this.onExit=onExit }
  async execute() { this.onExit(); return '已退出计划模式' }
}

export class SubAgentTool extends Tool {
  constructor({ api, systemPromptBase, tools }) {
    super({ name:'Agent', description:'开一个子 agent 独立完成任务', input_schema:{ type:'object', properties:{ task:{ type:'string' } }, required:['task'] } })
    this.api=api; this.systemPromptBase=systemPromptBase; this.tools=tools
  }
  async execute(input) {
    const { Agent } = await import('./agent.mjs')
    const sub = new Agent({ api:this.api, systemPrompt:this.systemPromptBase, tools:this.tools, maxTurns:20 })
    try { return await sub.run(input.task) || '(no result)' }
    catch(e) { return `SubAgent error: ${e.message}` }
  }
}

export class HttpFetchTool extends Tool {
  constructor() {
    super({ name:'HttpFetch', description:'发送 HTTP 请求', input_schema:{ type:'object', properties:{ url:{ type:'string' }, method:{ type:'string', enum:['GET','POST','PUT','DELETE'], default:'GET' }, body:{ type:'string' } }, required:['url'] } })
  }
  async execute(input) {
    try { const r = await fetch(input.url, { method:input.method||'GET', body:input.body }); return `HTTP ${r.status}\n${(await r.text()).slice(0,5000)}` }
    catch(e) { throw new Error(`HTTP failed: ${e.message}`) }
  }
}

export class MultiModelComparator {
  constructor({ apiClients }) { this.clients = apiClients }
  async compare(prompt) {
    return await Promise.all(this.clients.map(async ({ name, api, model }) => {
      const start = Date.now()
      try { const r = await api.createMessage({ system:'你是助手。', messages:[{role:'user',content:prompt}], maxTokens:1000 }); return { name, model, content:r.choices[0].message.content, duration:Date.now()-start } }
      catch(e) { return { name, model, content:null, error:e.message, duration:Date.now()-start } }
    }))
  }
}
