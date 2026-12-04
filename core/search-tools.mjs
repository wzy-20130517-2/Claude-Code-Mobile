// Claude Code Mobile - 搜索工具
import { Tool } from './tools.mjs'
import { execSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { resolve, join } from 'node:path'

export class BashTool extends Tool {
  constructor() {
    super({ name: 'Bash', description: '执行 shell 命令', input_schema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } }, required: ['command'] } })
  }
  async execute(input) {
    try { return execSync(input.command, { timeout: input.timeout || 30000, encoding: 'utf-8', shell: '/system/bin/sh' }) || '(no output)' }
    catch (e) { return `Error: ${e.message}` }
  }
}

export class GlobTool extends Tool {
  constructor() {
    super({ name: 'Glob', description: 'glob 模式查找文件', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] } })
  }
  async execute(input) {
    const root = resolve(input.path || '.')
    let regex = '^' + input.pattern.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\./g, '\\.') + '$'
    const r = new RegExp(regex)
    const results = []
    const walk = (dir) => {
      let entries; try { entries = readdirSync(dir) } catch { return }
      for (const e of entries) {
        if (e.startsWith('.') || e === 'node_modules') continue
        const full = join(dir, e); let s; try { s = statSync(full) } catch { continue }
        if (r.test(full.replace(root + '/', ''))) results.push(full)
        if (s.isDirectory()) walk(full)
      }
    }
    walk(root)
    return results.slice(0, 500).join('\n') || '(no matches)'
  }
}

export class GrepTool extends Tool {
  constructor() {
    super({ name: 'Grep', description: '正则搜索文件内容', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, include: { type: 'string' } }, required: ['pattern'] } })
  }
  async execute(input) {
    const root = resolve(input.path || '.')
    const r = new RegExp(input.pattern, 'g')
    const matches = []
    const walk = (dir) => {
      let entries; try { entries = readdirSync(dir) } catch { return }
      for (const e of entries) {
        if (e.startsWith('.') || e === 'node_modules') continue
        const full = join(dir, e); let s; try { s = statSync(full) } catch { continue }
        if (s.isDirectory()) { walk(full); continue }
        let content; try { content = require('fs').readFileSync(full, 'utf-8') } catch { continue }
        const lines = content.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (r.test(lines[i])) { matches.push(`${full}:${i+1}:${lines[i]}`); if (matches.length >= 200) return }
        }
      }
    }
    walk(root)
    return matches.join('\n') || '(no matches)'
  }
}
