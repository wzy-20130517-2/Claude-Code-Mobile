// Claude Code Mobile - 撤销
import { Tool } from './tools.mjs'
import { existsSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
export class UndoStore {
  constructor(rootDir = '.claude-code-mobile/undo') {
    this.rootDir = rootDir; if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
  }
  saveSnapshot(filePath, content) {
    const hash = createHash('md5').update(filePath).digest('hex').slice(0,8)
    const dir = join(this.rootDir, hash); if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const fileName = `${Date.now()}_${filePath.replace(/[\/\\]/g,'_')}`; const file = join(dir, fileName)
    writeFileSync(`${file}.meta`, filePath, 'utf-8'); writeFileSync(file, content, 'utf-8'); return file
  }
  getHistory(filePath) {
    const hash = createHash('md5').update(filePath).digest('hex').slice(0,8); const dir = join(this.rootDir, hash)
    return existsSync(dir) ? readdirSync(dir).filter(f => !f.endsWith('.meta')).sort().reverse().map(f => ({ timestamp:parseInt(f.split('_')[0]), file:join(dir,f), originalPath:filePath })) : []
  }
  rollback(snapshot, targetPath) { writeFileSync(targetPath, readFileSync(snapshot.file,'utf-8'), 'utf-8'); return true }
}
export class UndoableEditTool extends Tool {
  constructor(undoStore) {
    super({ name:'Edit', description:'编辑文件（带撤销）', input_schema:{ type:'object', properties:{ file_path:{ type:'string' }, old_string:{ type:'string' }, new_string:{ type:'string' } }, required:['file_path','old_string','new_string'] } })
    this.undoStore = undoStore
  }
  async execute(input) {
    const p = input.file_path; if (!existsSync(p)) throw new Error('File not found')
    const original = readFileSync(p, 'utf-8'); this.undoStore.saveSnapshot(p, original)
    const n = original.split(input.old_string).length - 1; if (n===0) throw new Error('old_string not found'); if (n>1) throw new Error('old_string not unique')
    writeFileSync(p, original.replace(input.old_string, input.new_string), 'utf-8'); return 'Edited (可 /undo 回滚)'
  }
}
