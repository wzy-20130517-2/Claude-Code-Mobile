// Claude Code Mobile - Hook 系统
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
export class HookManager {
  constructor(configPath = './hooks.json', logger) {
    this.configPath = configPath; this.logger = logger || console; this.hooks = this._loadConfig()
  }
  _loadConfig() {
    try { if (!existsSync(this.configPath)) return {}; return JSON.parse(readFileSync(this.configPath,'utf-8')) }
    catch(e) { this.logger.warn(`[Hooks] ${e.message}`); return {} }
  }
  async trigger(event, context) {
    const hooks = this.hooks[event] || []
    for (const hook of hooks) {
      if (hook.matcher && context.tool && !context.tool.match(new RegExp(hook.matcher))) continue
      await this._runHook(hook, context)
    }
  }
  async _runHook(hook, context) {
    const env = { ...process.env, EVENT: context.event || '', TOOL_NAME: context.tool || '', TOOL_INPUT: JSON.stringify(context.input || {}), TOOL_OUTPUT: String(context.output||'').slice(0,1000) }
    try { execSync(hook.command, { env, encoding:'utf-8', timeout:hook.timeout||5000, shell:'/system/bin/sh' }) }
    catch(e) { this.logger.warn(`[Hook] ${hook.command} failed: ${e.message}`) }
  }
}
