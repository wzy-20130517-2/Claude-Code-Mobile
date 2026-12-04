// Claude Code Mobile - LSP + 诊断 + 代码搜索
import { execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

export class LSPService {
  constructor(cwd = process.cwd()) {
    this.cwd = cwd
    this.ripgrepAvailable = false
    this._checkRipgrep()
  }

  _checkRipgrep() {
    try {
      execSync('rg --version', { cwd: this.cwd, stdio: 'ignore' })
      this.ripgrepAvailable = true
    } catch { this.ripgrepAvailable = false }
  }

  // 代码搜索（用 ripgrep）
  search(pattern, path = '.', options = {}) {
    if (!this.ripgrepAvailable) {
      // 回退到 grep
      try {
        const result = execSync(`grep -rn "${pattern.replace(/"/g, '\\"')}" ${path} --include="*.js" --include="*.ts" --include="*.py" --include="*.java" 2>/dev/null | head -50`, {
          cwd: this.cwd, encoding: 'utf-8', maxBuffer: 1024*1024, shell: '/system/bin/sh',
        })
        return result || '(no results)'
      } catch { return '(no results)' }
    }

    const ext = options.ext || '--type-add code:*.{js,ts,tsx,jsx,py,java,go,rs,cpp,h,rb,php} --type code'
    try {
      const result = execSync(`rg -n "${pattern.replace(/"/g, '\\"')}" ${path} ${ext} 2>/dev/null | head -50`, {
        cwd: this.cwd, encoding: 'utf-8', maxBuffer: 1024*1024, shell: '/system/bin/sh',
      })
      return result || '(no results)'
    } catch { return '(no results)' }
  }

  // ESLint 诊断
  lint(path = '.') {
    try {
      const result = execSync(`npx eslint "${path}" --format json 2>/dev/null`, {
        cwd: this.cwd, encoding: 'utf-8', maxBuffer: 1024*1024, shell: '/system/bin/sh',
      })
      return result || '(no issues)'
    } catch { return '(lint not available)' }
  }

  // TypeScript 类型检查
  tsc(path = '.') {
    try {
      const result = execSync(`npx tsc --noEmit 2>&1 | head -50`, {
        cwd: this.cwd, encoding: 'utf-8', maxBuffer: 1024*1024, shell: '/system/bin/sh',
      })
      return result || '(no errors)'
    } catch { return '(tsc not available)' }
  }

  // 跳转到定义（简单实现：用 grep 找 export/function/class）
  gotoDefinition(name, path = '.') {
    return this.search(`export (function|class|const|let|var) ${name}|${name}\\s*[=:]`, path, { ext: '' })
  }

  // 查找引用
  findReferences(name, path = '.') {
    return this.search(name, path, { ext: '' })
  }
}
