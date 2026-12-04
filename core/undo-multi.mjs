// Claude Code Mobile - 跨文件 Undo
import { existsSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export class MultiUndoStore {
  constructor(rootDir = '.claude-code-mobile/undo') {
    this.rootDir = rootDir
    if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
    this.snapshots = []  // 操作栈
  }

  // 开始一组操作（标记起始点）
  beginGroup() {
    this.snapshots.push({ type: 'group_start', timestamp: Date.now() })
  }

  // 保存单个文件快照
  saveSnapshot(filePath, content) {
    const dir = join(this.rootDir, `${Date.now()}_${filePath.replace(/[\/\\]/g, '_')}`)
    writeFileSync(dir, content, 'utf-8')
    this.snapshots.push({ type: 'file', path: filePath, file: dir, timestamp: Date.now() })
  }

  // 结束一组操作
  endGroup() {
    this.snapshots.push({ type: 'group_end', timestamp: Date.now() })
  }

  // 撤销上一次操作（或最后一组操作）
  undo() {
    // 找到最后一个操作或操作组
    const groupEnd = this.snapshots.map((s, i) => ({ s, i })).filter(x => x.s.type === 'group_end').pop()
    if (groupEnd) {
      // 撤销整个组
      const startIdx = this._findGroupStart(groupEnd.i)
      const files = this.snapshots.slice(startIdx + 1, groupEnd.i).filter(s => s.type === 'file')
      const results = []
      for (const f of files) {
        if (existsSync(f.file)) {
          writeFileSync(f.path, readFileSync(f.file, 'utf-8'), 'utf-8')
          results.push(`回滚: ${f.path}`)
        }
      }
      this.snapshots.splice(startIdx, groupEnd.i - startIdx + 1)
      return results
    }

    // 撤销单个文件
    const lastFile = this.snapshots.map((s, i) => ({ s, i })).filter(x => x.s.type === 'file').pop()
    if (lastFile) {
      if (existsSync(lastFile.s.file)) {
        writeFileSync(lastFile.s.path, readFileSync(lastFile.s.file, 'utf-8'), 'utf-8')
        this.snapshots.splice(lastFile.i, 1)
        return [`回滚: ${lastFile.s.path}`]
      }
    }
    return []
  }
}
