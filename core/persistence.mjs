// Claude Code Mobile - 持久化
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export class ClaudeMdLoader {
  static load(cwd, maxDepth = 5) {
    let dir = cwd; const contents = []
    for (let i = 0; i < maxDepth; i++) {
      const claudeMd = join(dir, 'CLAUDE.md')
      if (existsSync(claudeMd)) contents.push({ path: claudeMd, content: readFileSync(claudeMd, 'utf-8').slice(0,10000) })
      const parent = join(dir, '..'); if (parent === dir) break; dir = parent
    }
    return contents
  }
  static format(contents) { return contents.length === 0 ? '' : '\n\n# 项目上下文 (CLAUDE.md)\n\n' + contents.map(c => `## ${c.path}\n${c.content}\n`).join('\n') }
}

export class SessionStore {
  constructor(rootDir = '.claude-code-mobile') {
    this.rootDir = rootDir; this.sessionsDir = join(rootDir, 'sessions')
    if (!existsSync(this.sessionsDir)) mkdirSync(this.sessionsDir, { recursive: true })
  }
  save(sid, data) { writeFileSync(join(this.sessionsDir, `${sid}.json`), JSON.stringify(data,null,2), 'utf-8') }
  load(sid) { const f = join(this.sessionsDir, `${sid}.json`); return existsSync(f) ? JSON.parse(readFileSync(f,'utf-8')) : null }
  list() { return existsSync(this.sessionsDir) ? readdirSync(this.sessionsDir).filter(f => f.endsWith('.json')).map(f => f.replace('.json','')) : [] }
  latest() {
    const list = this.list(); if (list.length === 0) return null
    const s = list.map(id => ({ id, mtime: statSync(join(this.sessionsDir,`${id}.json`)).mtimeMs })).sort((a,b) => b.mtime - a.mtime)
    return s[0].id
  }
}
