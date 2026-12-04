// Claude Code Mobile - Tool 抽象
export class Tool {
  constructor({ name, description, input_schema }) {
    this.name = name
    this.description = description
    this.input_schema = input_schema
    this.mcpServer = null   // MCP 服务器名（可选）
    this.mcpTool = null     // MCP 工具名（可选）
  }
  async execute(input) { throw new Error('not implemented') }
  toSchema() { return { name: this.name, description: this.description, input_schema: this.input_schema } }
}
export class ToolRegistry {
  constructor() { this.tools = new Map() }
  register(t) { if (!(t instanceof Tool)) throw new Error('Must be Tool'); this.tools.set(t.name, t) }
  get(n) { return this.tools.get(n) }
  list() { return Array.from(this.tools.values()) }
  toSchemas() { return this.list().map(t => t.toSchema()) }
}
