// Claude Code Mobile - Skills 系统
import { Tool } from './tools.mjs'
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
export class SkillLoader {
  constructor(rootDir = './skills') {
    this.rootDir = rootDir; if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
  }
  list() {
    if (!existsSync(this.rootDir)) return []
    return readdirSync(this.rootDir).filter(f => f.endsWith('.md')).map(f => {
      const content = this.read(f)
      return { name: f.replace('.md',''), description: this._extractDescription(content) }
    })
  }
  read(name) { const f = join(this.rootDir, name.endsWith('.md')?name:`${name}.md`); return existsSync(f) ? readFileSync(f,'utf-8') : '' }
  write(name, content) { const f = join(this.rootDir, name.endsWith('.md')?name:`${name}.md`); writeFileSync(f,content,'utf-8') }
  _extractDescription(content) { const m = content.match(/^---\n([\s\S]*?)\n---/); if (!m) return ''; const dl = m[1].split('\n').find(l => l.startsWith('description:')); return dl ? dl.replace('description:','').trim() : '' }
  format() { const s = this.list(); return s.length === 0 ? '' : '\n\n# 可用 Skills\n\n' + s.map(s => `- \`/${s.name}\`: ${s.description}`).join('\n') + '\n' }
}
export class SkillTool extends Tool {
  constructor(loader) {
    super({ name:'Skill', description:'调用一个 skill', input_schema:{ type:'object', properties:{ name:{ type:'string' }, args:{ type:'string' } }, required:['name'] } })
    this.loader = loader
  }
  async execute(input) {
    const content = this.loader.read(input.name)
    if (!content) throw new Error(`Skill "${input.name}" not found`)
    return `Skill /${input.name} 展开:\n\n${content.replace(/^---[\s\S]*?---\n/,'')}`
  }
}
