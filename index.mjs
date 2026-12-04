// Claude Code Mobile v0.3.0
import { readFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { ApiClient } from './core/api.mjs'
import { Agent } from './core/agent.mjs'
import { ToolRegistry } from './core/tools.mjs'
import { SYSTEM_PROMPT, SESSION_START_PROMPT } from './core/prompts.mjs'
import { FileReadTool, FileWriteTool, FileEditTool } from './core/file-tools.mjs'
import { BashTool, GlobTool, GrepTool } from './core/search-tools.mjs'
import { TodoWriteTool, WebFetchTool, AskUserSimpleTool } from './core/extra-tools.mjs'
import { CompactService } from './core/compact.mjs'
import { autoCompact } from './core/auto-compact.mjs'
import { ClaudeMdLoader, SessionStore } from './core/persistence.mjs'
import { setupAutoSession } from './core/session-auto.mjs'
import { GitStatusTool, GitDiffTool, GitLogTool, GitCommitTool, GitAddTool } from './core/git.mjs'
import { MultiUndoStore } from './core/undo-multi.mjs'
import { SkillLoader, SkillTool } from './core/skills.mjs'
import { HookManager } from './core/hooks.mjs'
import { Exporter } from './core/export.mjs'
import { PlanMode, EnterPlanModeTool, ExitPlanModeTool } from './core/plan.mjs'
import { PermissionManager } from './core/permissions.mjs'
import { MCPClient } from './core/mcp-client.mjs'
import { runNonInteractive } from './core/noninteractive.mjs'

const C = { reset: '\x1b[0m', dim: '\x1b[2m', green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m', red: '\x1b[31m', bold: '\x1b[1m', orange: '\x1b[38;5;208m', bg: '\x1b[48;5;235m' }

function loadConfig() {
  if (!existsSync('./config.json')) { process.stderr.write(`${C.red}错误: config.json 不存在${C.reset}\n`); process.exit(1) }
  const config = JSON.parse(readFileSync('./config.json', 'utf-8'))
  if (!config.url || !config.apiKey || !config.model) { process.stderr.write(`${C.red}错误: 配置不完整${C.reset}\n`); process.exit(1) }
  return config
}

async function askUser(question) {
  const rl = await import('node:readline').then(m => m.createInterface({ input: process.stdin, output: process.stdout }))
  return new Promise(resolve => { rl.question(`${question}\n> `, a => { rl.close(); resolve(a.trim()) }) })
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  return `${(ms / 60000).toFixed(1)}m`
}

async function main() {
  // 非交互模式
  const args = process.argv.slice(2)
  if (args[0] === '-c' || args[0] === '--command') {
    const prompt = args.slice(1).join(' ')
    if (!prompt) { process.stderr.write('错误: 需要提供命令\n'); process.exit(1) }
    const config = loadConfig()
    const api = new ApiClient({ baseUrl: config.url, apiKey: config.apiKey, model: config.model })
    const agent = new Agent({ api, systemPrompt: SYSTEM_PROMPT, tools: [], maxTurns: 5 })
    const result = await runNonInteractive(agent, prompt)
    process.stdout.write(result + '\n')
    process.exit(0)
  }

  // Logo
  const I = 35
  const clawdLines = [
    ` ${C.orange}▐${C.orange}${C.bg}▛███▜${C.reset}${C.orange}▌${C.reset}`,
    `${C.orange}▝▜${C.orange}${C.bg}█████${C.reset}${C.orange}▛▘${C.reset}`,
    ` ${C.orange}▘▘ ▝▝ ${C.reset}`,
  ]
  const pad = ' '.repeat(13)
  const logoLines = [
    `${C.orange}╭─ Claude Code v0.3.0 ${'─'.repeat(I-20)}╮${C.reset}`,
    `${C.orange}│${C.reset}${' '.repeat(I)}${C.orange}│${C.reset}`,
    `${C.orange}│${C.reset}${pad}${clawdLines[0]}${pad}${C.orange}│${C.reset}`,
    `${C.orange}│${C.reset}${pad}${clawdLines[1]}${pad}${C.orange}│${C.reset}`,
    `${C.orange}│${C.reset}${pad}${clawdLines[2]}${pad}${C.orange}│${C.reset}`,
    `${C.orange}│${C.reset}${' '.repeat(I)}${C.orange}│${C.reset}`,
    `${C.orange}│${C.reset}${' '.repeat(9)}欢迎使用 Claude Code${' '.repeat(9)}${C.orange}│${C.reset}`,
    `${C.orange}╰${'─'.repeat(I)}╯${C.reset}`,
  ].join('\n')
  process.stdout.write('\n' + logoLines + '\n\n')

  const config = loadConfig()
  const api = new ApiClient({ baseUrl: config.url, apiKey: config.apiKey, model: config.model })

  const test = await api.testConnection()
  if (!test.ok) { process.stderr.write(`${C.red}错误: API 连接失败${C.reset}\n${test.error}\n`); process.exit(1) }

  const sessionStore = new SessionStore()
  const sessionId = randomUUID().slice(0, 8)
  let todos = []

  const permManager = new PermissionManager()
  const hookManager = new HookManager('./hooks.json')
  await hookManager.trigger('SessionStart', { event: 'SessionStart' })

  const skillLoader = new SkillLoader('./skills')
  const claudeMd = ClaudeMdLoader.load(process.cwd())
  if (claudeMd.length > 0) process.stdout.write(`${C.dim}加载了 ${claudeMd.length} 个 CLAUDE.md 文件${C.reset}\n`)

  const registry = new ToolRegistry()
  registry.register(new FileReadTool())
  registry.register(new FileWriteTool())
  registry.register(new FileEditTool())
  registry.register(new BashTool())
  registry.register(new GlobTool())
  registry.register(new GrepTool())
  registry.register(new TodoWriteTool())
  registry.register(new WebFetchTool())
  registry.register(new AskUserSimpleTool(askUser))
  registry.register(new GitStatusTool())
  registry.register(new GitDiffTool())
  registry.register(new GitLogTool())
  registry.register(new GitAddTool())
  registry.register(new GitCommitTool())
  registry.register(new SkillTool(skillLoader))

  const multiUndo = new MultiUndoStore()
  const planMode = new PlanMode()
  registry.register(new EnterPlanModeTool(() => planMode.enable()))
  registry.register(new ExitPlanModeTool(() => planMode.disable()))

  const compactService = new CompactService({ api })

  // MCP
  const mcpClient = new MCPClient()
  await mcpClient.loadConfig('./mcp.json')
  for (const tool of mcpClient.getAllTools()) {
    registry.register(new (class extends (await import('./core/tools.mjs')).Tool {
      constructor() {
        super({ name: tool.name, description: tool.description, input_schema: tool.input_schema })
        this.mcpServer = tool.mcpServer
        this.mcpTool = tool.mcpTool
      }
      async execute(input) {
        const result = await mcpClient.callTool(this.mcpServer, this.mcpTool, input)
        return JSON.stringify(result)
      }
    })())
  }
  if (Object.keys(mcpClient.servers).length > 0) {
    process.stdout.write(`${C.dim}MCP: ${Object.keys(mcpClient.servers).length} 个服务器已连接${C.reset}\n`)
  }

  let systemPrompt = SYSTEM_PROMPT
    + SESSION_START_PROMPT
      .replace('{{DATE}}', new Date().toISOString().slice(0, 10))
      .replace('{{CWD}}', process.cwd())
    + ClaudeMdLoader.format(claudeMd)
    + skillLoader.format()

  const getCurrentSystemPrompt = () => systemPrompt + planMode.getSystemPromptAddition()

  const agent = new Agent({
    api,
    systemPrompt: getCurrentSystemPrompt(),
    tools: registry.list(),
    maxTurns: 100,
    onText: (text) => process.stdout.write(text),
    onToolUse: (block) => {
      process.stdout.write(`\n${C.dim}[工具: ${block.name}]${C.reset}\n`)
    },
    onToolResult: (tool, block, result) => {
      const preview = typeof result === 'string' ? result.slice(0, 200) : JSON.stringify(result).slice(0, 200)
      process.stdout.write(`${C.dim}  → ${preview}${result.length > 200 ? '...' : ''}${C.reset}\n`)
    },
    onError: (e) => process.stderr.write(`\n${C.red}错误: ${e.message}${C.reset}\n`),
    onTodoUpdate: (newTodos) => {
      todos = newTodos
      process.stdout.write(`\n${C.bold}待办:${C.reset}\n`)
      newTodos.forEach(t => {
        const mark = t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[*]' : '[ ]'
        process.stdout.write(`${mark} ${t.content}\n`)
      })
    },
    onPermissionRequest: async (tool, input) => {
      return await permManager.checkPermission(tool.name, input, askUser)
    },
  })

  // 自动会话管理
  const { tryResume } = setupAutoSession(agent, sessionId, sessionStore)
  const resumed = tryResume()
  if (resumed) {
    process.stdout.write(`${C.dim}已恢复上次会话 (${resumed.messages.length} 条消息)${C.reset}\n`)
  }

  process.stdout.write(`${C.dim}输入消息开始对话，/help 查看命令${C.reset}\n`)
  process.stdout.write(`${C.dim}行末加 \\ 换行，Ctrl+C 打断 AI 回复${C.reset}\n`)

  const startTime = Date.now()
  const lineBuffer = []
  let processing = false
  let abortController = null

  const handleCommand = async (input) => {
    const cmd = input.slice(1).trim()
    const [name, ...args] = cmd.split(/\s+/)
    switch (name) {
      case 'help':
        return `命令:
/help       帮助
/clear      清空历史
/cost       Token 用量
/compact    压缩上下文
/todos      待办列表
/plan       计划模式
/undo       撤销修改
/export     导出对话
/skills     技能列表
/save       保存会话
/load       列出会话
/resume     恢复会话
/exit       退出`
      case 'clear': agent.clear(); return '已清空'
      case 'exit': case 'quit': process.exit(0)
      case 'cost': {
        const u = agent.getTokenUsage()
        const total = u.input + u.output + u.cacheRead
        return `Token: ${total} (输入: ${u.input}, 输出: ${u.output}, 缓存: ${u.cacheRead})`
      }
      case 'compact': {
        const result = await compactService.compact(agent.getHistory())
        agent.setHistory(result.messages)
        return '上下文已压缩'
      }
      case 'todos':
        if (todos.length === 0) return '(无)'
        return todos.map(t => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[*]' : '[ ]'} ${t.content}`).join('\n')
      case 'plan':
        agent.systemPrompt = getCurrentSystemPrompt()
        return planMode.toggle()
      case 'undo': {
        const results = multiUndo.undo()
        return results.length > 0 ? results.join('\n') : '没有可撤销的操作'
      }
      case 'export': {
        const file = args[0] || `对话-${Date.now()}.md`
        Exporter.save(agent.getHistory(), file)
        return `已导出到 ${file}`
      }
      case 'skills': {
        const list = skillLoader.list()
        return list.length > 0 ? list.map(s => `  ${s.name} - ${s.description}`).join('\n') : '(无)'
      }
      case 'save': {
        sessionStore.save(sessionId, { sessionId, messages: agent.getHistory(), todos, tokenUsage: agent.getTokenUsage() })
        return '会话已保存'
      }
      case 'load': return sessionStore.list().join('\n') || '(无)'
      case 'resume': {
        const data = tryResume()
        if (!data) return '没有保存的会话'
        return `已恢复会话 (${data.messages.length} 条消息)`
      }
      default: return `未知命令: /${name}`
    }
  }

  const promptStr = '\n>>> '
  process.stdout.write(promptStr)

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  process.stdin.on('data', async (data) => {
    for (const ch of data) {
      // Ctrl+C：打断 AI 或退出
      if (ch === '\x03') {
        if (processing && abortController) {
          // 打断 AI
          abortController.abort()
          agent.abort()
          process.stdout.write('\n[已打断]\n')
          processing = false
          abortController = null
          process.stdout.write(promptStr)
        } else {
          process.exit(0)
        }
        return
      }

      if (ch === '\x7f') {
        if (lineBuffer.length > 0) {
          lineBuffer.pop()
          process.stdout.write('\x1b[2K\r' + promptStr.replace('\n', '') + lineBuffer.join(''))
        }
        continue
      }

      if (ch === '\r' || ch === '\n') {
        const raw = lineBuffer.join('')

        // 行末是反斜杠 → 续行
        if (raw.endsWith('\\')) {
          lineBuffer[lineBuffer.length - 1] = '\n'  // 把反斜杠换成换行符
          process.stdout.write('\n> ')
          continue
        }

        const input = raw.trim()
        lineBuffer.length = 0
        process.stdout.write('\n')

        if (!input) { process.stdout.write(promptStr); return }

        if (processing) return
        processing = true
        abortController = new AbortController()

        if (input.startsWith('/')) {
          try { process.stdout.write(await handleCommand(input) + '\n') }
          catch (e) { process.stderr.write(`${C.red}错误: ${e.message}${C.reset}\n`) }
          processing = false
          abortController = null
          process.stdout.write(promptStr)
          return
        }

        try {
          const start = Date.now()
          await agent.run(input, { signal: abortController.signal })
          const dur = formatDuration(Date.now() - start)
          process.stdout.write(`\n${C.dim}(${dur})${C.reset}\n`)
          sessionStore.save(sessionId, { sessionId, messages: agent.getHistory(), todos, tokenUsage: agent.getTokenUsage() })
          await autoCompact(agent, compactService)
        } catch (e) {
          if (e.message !== 'Interrupted') {
            process.stderr.write(`\n${C.red}错误: ${e.message}${C.reset}\n`)
          }
        }
        processing = false
        abortController = null
        process.stdout.write(promptStr)
        return
      }

      if (ch >= ' ') {
        lineBuffer.push(ch)
        process.stdout.write(ch)
      }
    }
  })
}

main().catch(e => { process.stderr.write('Fatal: ' + e.message + '\n'); process.exit(1) })
