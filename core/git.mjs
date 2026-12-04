// Claude Code Mobile - Git 工具
import { Tool } from './tools.mjs'
import { execSync } from 'node:child_process'
function git(cwd, ...args) {
  try { return execSync(`git ${args.join(' ')}`, { cwd, encoding:'utf-8', maxBuffer:10*1024*1024, shell:'/system/bin/sh' }).trim() }
  catch(e) { return `Error: ${e.message}` }
}
export class GitStatusTool extends Tool {
  constructor() { super({ name:'GitStatus', description:'git status', input_schema:{ type:'object', properties:{ path:{ type:'string' } } } }) }
  async execute(input) { return git(input.path || process.cwd(), 'status') }
}
export class GitDiffTool extends Tool {
  constructor() { super({ name:'GitDiff', description:'git diff', input_schema:{ type:'object', properties:{ path:{ type:'string' }, staged:{ type:'boolean' } } } }) }
  async execute(input) { const a = ['diff']; if(input.staged) a.push('--staged'); return git(input.path || process.cwd(), ...a) }
}
export class GitLogTool extends Tool {
  constructor() { super({ name:'GitLog', description:'git log', input_schema:{ type:'object', properties:{ path:{ type:'string' }, limit:{ type:'number' } } } }) }
  async execute(input) { return git(input.path || process.cwd(), 'log', '--oneline', `-n ${input.limit||20}`) }
}
export class GitCommitTool extends Tool {
  constructor() { super({ name:'GitCommit', description:'git commit', input_schema:{ type:'object', properties:{ path:{ type:'string' }, message:{ type:'string' } }, required:['message'] } }) }
  async execute(input) { return git(input.path || process.cwd(), 'commit', '-m', `"${input.message.replace(/"/g,'\\"')}"`) }
}
export class GitAddTool extends Tool {
  constructor() { super({ name:'GitAdd', description:'git add', input_schema:{ type:'object', properties:{ path:{ type:'string' }, files:{ type:'array', items:{ type:'string' } } }, required:['files'] } }) }
  async execute(input) { return git(input.path || process.cwd(), 'add', ...input.files.map(f => `"${f}"`)) }
}
