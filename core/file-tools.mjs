// Claude Code Mobile - 文件工具（带 Undo 支持）
import { Tool } from './tools.mjs'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

export class FileReadTool extends Tool {
  constructor() {
    super({
      name: 'Read', description: '读取文件内容',
      input_schema: { type: 'object', properties: { file_path: { type: 'string' }, start_line: { type: 'number' }, end_line: { type: 'number' } }, required: ['file_path'] }
    })
  }
  async execute(input) {
    const p = resolve(input.file_path)
    if (!existsSync(p)) throw new Error(`File not found: ${p}`)
    const content = readFileSync(p, 'utf-8')
    const lines = content.split('\n')
    const start = input.start_line || 0
    const end = input.end_line || lines.length
    return lines.slice(start, end).map((line, i) => `${String(start + i + 1).padStart(5)}| ${line}`).join('\n')
  }
}

export class FileWriteTool extends Tool {
  constructor(undoStore) {
    super({
      name: 'Write', description: '写入文件（覆盖）',
      input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] }
    })
    this.undoStore = undoStore
  }
  async execute(input) {
    const p = resolve(input.file_path)
    // 如果文件已存在，先保存快照
    if (existsSync(p) && this.undoStore) {
      const oldContent = readFileSync(p, 'utf-8')
      this.undoStore.saveSnapshot(p, oldContent)
    }
    writeFileSync(p, input.content, 'utf-8')
    return `Wrote ${input.content.length} bytes`
  }
}

export class FileEditTool extends Tool {
  constructor(undoStore) {
    super({
      name: 'Edit', description: '精确替换文件中的字符串',
      input_schema: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['file_path', 'old_string', 'new_string'] }
    })
    this.undoStore = undoStore
  }
  async execute(input) {
    const p = resolve(input.file_path)
    if (!existsSync(p)) throw new Error('File not found')
    const content = readFileSync(p, 'utf-8')
    // 先保存快照
    if (this.undoStore) this.undoStore.saveSnapshot(p, content)
    const occurrences = content.split(input.old_string).length - 1
    if (occurrences === 0) throw new Error('old_string not found')
    if (occurrences > 1) throw new Error('old_string not unique')
    writeFileSync(p, content.replace(input.old_string, input.new_string), 'utf-8')
    return `Edited ${p}`
  }
}
