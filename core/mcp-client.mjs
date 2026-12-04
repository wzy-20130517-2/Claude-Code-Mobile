// Claude Code Mobile - MCP 客户端
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

export class MCPClient {
  constructor(config) {
    this.config = config
    this.servers = new Map()
  }

  async loadConfig(path = './mcp.json') {
    try {
      if (!existsSync(path)) return
      const cfg = JSON.parse(readFileSync(path, 'utf-8'))
      for (const [name, srv] of Object.entries(cfg.mcpServers || {})) {
        await this.addServer(name, srv)
      }
    } catch {}
  }

  async addServer(name, config) {
    const proc = spawn(config.command, config.args || [], {
      env: { ...process.env, ...config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const tools = await this._handshake(proc, name)
    this.servers.set(name, { proc, tools, config })
    return tools
  }

  async _handshake(proc, name) {
    // 发送 initialize 请求
    const initReq = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'claude-code-mobile', version: '0.3.0' },
      },
    }
    proc.stdin.write(JSON.stringify(initReq) + '\n')

    // 等待 tools/list 响应
    return new Promise((resolve) => {
      let buffer = ''
      const onData = (chunk) => {
        buffer += chunk.toString()
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line)
            if (msg.id === 1 && msg.result) {
              // 收到 initialize 响应，发送 tools/list
              proc.stdin.write(JSON.stringify({
                jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
              }) + '\n')
            } else if (msg.id === 2 && msg.result) {
              proc.stdout.removeListener('data', onData)
              resolve(msg.result.tools || [])
            }
          } catch {}
        }
      }
      proc.stdout.on('data', onData)
      setTimeout(() => { proc.stdout.removeListener('data', onData); resolve([]) }, 5000)
    })
  }

  getAllTools() {
    const all = []
    for (const [name, srv] of this.servers) {
      for (const tool of srv.tools) {
        all.push({
          name: `mcp_${name}_${tool.name}`,
          description: `[MCP:${name}] ${tool.description || ''}`,
          input_schema: tool.inputSchema || {},
          mcpServer: name,
          mcpTool: tool.name,
        })
      }
    }
    return all
  }

  async callTool(serverName, toolName, args) {
    const srv = this.servers.get(serverName)
    if (!srv) throw new Error(`Server ${serverName} not found`)

    return new Promise((resolve, reject) => {
      const req = {
        jsonrpc: '2.0', id: Date.now(), method: 'tools/call',
        params: { name: toolName, arguments: args },
      }
      srv.proc.stdin.write(JSON.stringify(req) + '\n')

      let buffer = ''
      const onData = (chunk) => {
        buffer += chunk.toString()
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line)
            if (msg.id === req.id) {
              srv.proc.stdout.removeListener('data', onData)
              resolve(msg.result || {})
            }
          } catch {}
        }
      }
      srv.proc.stdout.on('data', onData)
      setTimeout(() => { srv.proc.stdout.removeListener('data', onData); reject(new Error('MCP timeout')) }, 30000)
    })
  }

  async stopAll() {
    for (const [, srv] of this.servers) {
      try { srv.proc.kill() } catch {}
    }
    this.servers.clear()
  }
}
