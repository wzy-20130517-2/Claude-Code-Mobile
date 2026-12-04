// Claude Code Mobile - 工具审批 + 缓存
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

export class PermissionManager {
  constructor(cacheFile = '.claude-code-mobile/perm_cache.json') {
    this.cacheFile = cacheFile
    this.cache = this._loadCache()
  }

  _loadCache() {
    try {
      if (!existsSync(this.cacheFile)) return {}
      return JSON.parse(readFileSync(this.cacheFile, 'utf-8'))
    } catch { return {} }
  }

  _saveCache() {
    try {
      const dir = this.cacheFile.split('/').slice(0, -1).join('/')
      if (dir && !existsSync(dir)) { const mkdirSync = require('node:fs').mkdirSync; mkdirSync(dir, { recursive: true }) }
      writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 2), 'utf-8')
    } catch {}
  }

  // 检查是否已缓存
  checkCache(toolName, input) {
    const key = `${toolName}:${JSON.stringify(input)}`
    return this.cache[key]
  }

  // 记录决定
  recordDecision(toolName, input, allowed) {
    const key = `${toolName}:${JSON.stringify(input)}`
    this.cache[key] = allowed
    this._saveCache()
  }

  // 判断是否需要审批
  async checkPermission(toolName, input, onAsk) {
    // 检查缓存
    const cached = this.checkCache(toolName, input)
    if (cached !== undefined) return cached

    // 危险操作定义
    const dangerous = {
      Bash: /rm\s+-rf|mkfs|format|dd\s+if=|:\(\)|>\/dev/,
      Write: /.*/,
      Edit: /.*/,
      GitCommit: /.*/,
    }

    const pattern = dangerous[toolName]
    if (!pattern) return true  // 非危险工具自动批准

    const inputStr = JSON.stringify(input)
    if (!pattern.test(inputStr)) return true  // 不匹配危险模式

    // 需要用户确认
    const answer = await onAsk(`允许 ${toolName} 操作？\n  ${inputStr.slice(0, 200)}`)
    const allowed = answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes'
    this.recordDecision(toolName, input, allowed)
    return allowed
  }
}
