// Claude Code Mobile - 命令捕获（记录用户执行的命令）
import { execSync } from 'node:child_process'

export function captureCommand(command) {
  try {
    const history = execSync('history 2>/dev/null | tail -20', { encoding: 'utf-8', shell: '/system/bin/sh' })
    return history || ''
  } catch { return '' }
}
