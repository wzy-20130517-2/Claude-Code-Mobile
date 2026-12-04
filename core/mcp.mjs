// Claude Code Mobile - MCP 客户端
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
export class MCPClient {
  constructor({ command, args=[], env={}, logger }) {
    this.command=command; this.args=args; this.env=env; this.logger=logger||console
    this.process=null; this.tools=[]; this.requestId=0; this.pendingRequests=new Map(); this.buffer=''
  }
  async start() {
    return new Promise((resolve,reject) => {
      try { this.process = spawn(this.command, this.args, { env:{...process.env,...this.env}, stdio:['pipe','pipe','pipe'] }) } catch(e) { return reject(e) }
      this.process.stdout.on('data', chunk => this._handleData(chunk.toString()))
      this.process.stderr.on('data', ()=>{})
      this.process.on('error', reject)
      this.process.on('close', ()=>{})
      this._send({ jsonrpc:'2.0', id:++this.requestId, method:'initialize', params:{ protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{ name:'ccm', version:'0.3.0' } } })
      setTimeout(async () => { try { await this.listTools(); resolve() } catch(e) { reject(e) } }, 1000)
    })
  }
  _send(req) { this.process.stdin.write(JSON.stringify(req)+'\n') }
  _handleData(chunk) {
    this.buffer += chunk; const lines = this.buffer.split('\n'); this.buffer = lines.pop() || ''
    for (const line of lines) { if (!line.trim()) continue; try { const r = JSON.parse(line); if (r.id && this.pendingRequests.has(r.id)) { const {resolve,reject}=this.pendingRequests.get(r.id); this.pendingRequests.delete(r.id); r.error ? reject(new Error(r.error.message)) : resolve(r.result) } } catch(e) {} }
  }
  async _request(method, params={}) { const id=++this.requestId; return new Promise((resolve,reject)=>{ this.pendingRequests.set(id,{resolve,reject}); this._send({jsonrpc:'2.0',id,method,params}); setTimeout(()=>{if(this.pendingRequests.has(id)){this.pendingRequests.delete(id);reject(new Error('MCP timeout'))}},30000) }) }
  async listTools() { const r=await this._request('tools/list'); this.tools=r.tools||[]; return this.tools }
  async callTool(name, args) { return await this._request('tools/call', {name, arguments:args}) }
  async stop() { if (this.process) { this.process.kill(); this.process=null } }
}
export function loadMCPConfig(path='./mcp.json') { try { return JSON.parse(readFileSync(path,'utf-8')) } catch { return {mcpServers:{}} } }
