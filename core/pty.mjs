// Claude Code Mobile - PTY 伪终端 + 进程树清理
import { spawn } from 'node:child_process'

const activeChildren = new Set()

export function trackChild(proc) {
  activeChildren.add(proc)
  proc.on('exit', () => { activeChildren.delete(proc) })
}

export function killAllChildren() {
  for (const proc of activeChildren) {
    try { proc.kill('SIGKILL') } catch {}
  }
  activeChildren.clear()
}

process.on('exit', killAllChildren)
process.on('SIGINT', () => { killAllChildren(); process.exit(0) })
process.on('SIGTERM', () => { killAllChildren(); process.exit(0) })

export class PTYTysBox {
  constructor(command, args = [], options = {}) {
    this.command = command
    this.args = args
    this.cwd = options.cwd || process.cwd()
    this.env = options.env || {}
    this.timeout = options.timeout || 30000
    this.process = null
    this.output = ''
  }

  async run() {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: { ...process.env, ...this.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: '/system/bin/sh',
      })
      this.process = proc
      trackChild(proc)

      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch {}
        resolve({ stdout, stderr, exitCode: -1, timedOut: true })
      }, this.timeout)

      proc.stdout.on('data', (data) => { stdout += data.toString() })
      proc.stderr.on('data', (data) => { stderr += data.toString() })
      proc.on('close', (code) => {
        clearTimeout(timer)
        resolve({ stdout, stderr, exitCode: code, timedOut: false })
      })
      proc.on('error', (e) => { clearTimeout(timer); reject(e) })
    })
  }

  kill() {
    if (this.process) {
      try { this.process.kill('SIGKILL') } catch {}
      this.process = null
    }
  }
}

// 基于 PTY 的 Bash 工具（替换旧 BashTool）
import { Tool } from './tools.mjs'

export class PTYBashTool extends Tool {
  constructor() {
    super({
      name: 'Bash',
      description: '执行 shell 命令（基于 PTY，支持交互式命令）',
      input_schema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout: { type: 'number' },
        },
        required: ['command'],
      },
    })
  }

  async execute(input) {
    const pty = new PTYTysBox(input.command, [], {
      timeout: input.timeout || 30000,
    })
    const result = await pty.run()
    if (result.timedOut) {
      return `(超时) ${result.stdout}\n${result.stderr}`
    }
    const output = result.stdout + (result.stderr ? `\nstderr:\n${result.stderr}` : '')
    return output || '(no output)'
  }
}
