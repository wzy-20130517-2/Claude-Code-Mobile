// Claude Code Mobile - Hashline 工具集
// 基于 hashline 锚点系统的 Read/Edit/Grep 工具
// anchor 格式: "行号:local"（如 "22:abcde"），编辑时验证行未被改动

import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Tool } from './tools.mjs'
import {
  generateAnchor, parseAnchor, validateAnchor,
  findShifted, splitFileLines, formatHashlineContent
} from './hashline.mjs'
import { saveTextEdit } from './file-tools.mjs'
import { scanTextFiles } from './search-tools.mjs'

// ─── HashlineRead ──────────────────────────────────────────────
export class HashlineReadTool extends Tool {
  constructor() {
    super({
      name: 'HashlineRead',
      description: '读取文件内容，每行带 hashline 锚点（格式：行号:hash→内容）。读取后可用 HashlineEdit 的 anchor 精确编辑。anchor 验证行内容未被改动，比纯字符串匹配更安全。',
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '文件路径' },
          offset: { type: 'number', description: '起始行号（1-based，默认1）' },
          limit: { type: 'number', description: '读取行数（默认全部）' },
        },
        required: ['file_path'],
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      validateInput: ({ file_path, offset = 1, limit = 1 }) => {
        if (!file_path) return 'file_path 必填'
        if (![offset, limit].every(n => Number.isSafeInteger(n) && n > 0)) return 'offset 和 limit 必须是正整数'
      },
    })
  }

  async execute(input, ctx = {}) {
    const { file_path, offset, limit } = input
    const absPath = resolve(ctx.cwd || process.cwd(), file_path)
    if (!existsSync(absPath)) return `错误: 文件不存在: ${file_path}`
    const content = readFileSync(absPath, 'utf-8')
    return formatHashlineContent(content, offset, limit)
  }
}

// ─── HashlineEdit ──────────────────────────────────────────────
export class HashlineEditTool extends Tool {
  constructor(undoStore) {
    super({
      name: 'HashlineEdit',
      description: '使用 HashlineRead 或 HashlineGrep 的锚点编辑文件。批量编辑都按原始行号定位，重叠或锚点过期时整批拒绝。同一位置的插入保持输入顺序。write 只能单独使用。',
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '文件路径' },
          edits: {
            type: 'array',
            description: '编辑操作列表，按原文件的锚点定位',
            items: {
              type: 'object',
              required: ['op', 'content'],
              properties: {
                op: { type: 'string', enum: ['replace', 'insert_after', 'write'], description: '操作类型' },
                anchor: { type: 'string', description: '锚点字符串（如 "22:abcde"），insert_after 可用 "0:" 表示文件开头，"EOF" 表示文件末尾。write 不需要' },
                end_anchor: { type: 'string', description: 'replace 范围结束锚点（可选，用于批量替换多行）' },
                content: { type: 'string', description: '替换/插入的新内容。replace 空字符串=删除行' },
              },
            },
          },
        },
        required: ['file_path', 'edits'],
      },
      isReadOnly: () => false,
      isConcurrencySafe: () => false,
    })
    this.undoStore = undoStore
  }

  async execute(input, ctx = {}) {
    const { file_path, edits } = input
    if (!file_path || !Array.isArray(edits) || !edits.length) return '错误: file_path 和非空 edits 数组必填'
    const absPath = resolve(ctx.cwd || process.cwd(), file_path)
    if (!existsSync(absPath)) return `错误: 文件不存在: ${file_path}`
    const content = readFileSync(absPath, 'utf-8')
    const lines = splitFileLines(content)
    const ops = []
    for (const edit of edits) {
      if (typeof edit?.content !== 'string') return '错误: 每个操作必须提供字符串 content，删除行请显式传空字符串'
      if (edit.op !== 'replace' && edit.end_anchor !== undefined) return '错误: 只有 replace 能指定 end_anchor'
      if (edit.op === 'write') {
        if (edits.length !== 1 || edit.anchor !== undefined) return '错误: write 必须单独使用，不能指定锚点'
        if (content === edit.content) return '内容相同，文件未改动。'
        saveTextEdit(absPath, content, edit.content, this.undoStore)
        const count = splitFileLines(edit.content).length
        return `已写入 ${count} 行。` + (count ? `\n\n新内容前 ${Math.min(count, 10)} 行:\n${formatHashlineContent(edit.content, 1, 10)}` : '')
      }
      if (edit.op !== 'insert_after' && edit.op !== 'replace') return `错误: 无效的编辑操作 ${edit.op}`
      if (edit.anchor === '0:' || edit.anchor === 'EOF') {
        if (edit.op !== 'insert_after') return '错误: 0: 和 EOF 只能用于 insert_after'
        const at = edit.anchor === 'EOF' ? lines.length : 0
        ops.push({ start: at, end: at, content: edit.content })
        continue
      }

      const anchor = parseAnchor(edit.anchor)
      if (!anchor) {
        return `错误: 无效的 anchor: "${edit.anchor}"。格式应为 "行号:local"（如 "22:abcde"）`
      }

      // 验证 anchor
      const status = validateAnchor(anchor, lines)
      if (status === 'out_of_range') {
        return `错误: anchor ${edit.anchor} 行号超出范围（文件共 ${lines.length} 行）`
      }
      if (status === 'stale') {
        // 尝试搜索偏移
        const shift = findShifted(anchor, lines, 15)
        const currentAnchor = generateAnchor(lines[anchor.line - 1] || '', anchor.line)
        if (shift.found) {
          return `错误: anchor ${edit.anchor} 已过期（行内容已改动）。可能在第 ${shift.found} 行（新 anchor: ${generateAnchor(lines[shift.found - 1], shift.found)}）。请重新读取文件获取最新 anchor。`
        }
        if (shift.ambiguous) {
          return `错误: anchor ${edit.anchor} 已过期。多个候选行: ${shift.ambiguous.join(', ')}。请重新读取文件。`
        }
        return `错误: anchor ${edit.anchor} 已过期。第 ${anchor.line} 行当前内容: "${(lines[anchor.line - 1] || '').slice(0, 100)}"（当前 anchor: ${currentAnchor}）。请重新读取文件获取最新 anchor。`
      }

      if (edit.op === 'replace') {
        let endLine = anchor.line
        if (edit.end_anchor !== undefined) {
          const endAnchor = parseAnchor(edit.end_anchor)
          if (!endAnchor) return `错误: 无效的 end_anchor: "${edit.end_anchor}"`
          const endStatus = validateAnchor(endAnchor, lines)
          if (endStatus !== 'valid') return `错误: end_anchor ${edit.end_anchor} 已过期或无效`
          endLine = endAnchor.line
        }
        if (endLine < anchor.line) return '错误: end_anchor 不能早于起始锚点'
        ops.push({ start: anchor.line - 1, end: endLine, content: edit.content })
      } else {
        ops.push({ start: anchor.line, end: anchor.line, content: edit.content })
      }
    }

    // [start, end) 是原文件区间。零宽插入排在同起点的替换前，彼此保持提交顺序。
    ops.sort((a, b) => a.start - b.start || a.end - b.end)
    const breaks = content.match(/\r?\n/g) ?? []
    const defaultEol = breaks[0] ?? '\n'
    const chunks = []
    let cursor = 0
    const copyUntil = end => {
      for (; cursor < end; cursor++) chunks.push(lines[cursor], breaks[cursor] ?? defaultEol)
    }
    for (const op of ops) {
      if (op.start < cursor) return `错误: 第 ${op.start + 1} 行附近的编辑范围重叠，文件未改动。`
      copyUntil(op.start)
      const eol = breaks[op.end - 1] ?? breaks[op.start] ?? defaultEol
      if (op.content) {
        for (const line of splitFileLines(op.content)) chunks.push(line, eol)
      } else if (op.start === op.end) {
        chunks.push('', eol)
      }
      cursor = op.end
    }
    copyUntil(lines.length)
    if (!content.endsWith('\n')) chunks.pop()
    const newContent = chunks.join('')
    if (newContent === content) return '内容相同，文件未改动。'
    saveTextEdit(absPath, content, newContent, this.undoStore)

    const count = Math.ceil(chunks.length / 2)
    const summary = `已应用 ${ops.length} 个编辑操作。`
    if (!count) return summary + '文件已清空。'
    const focus = Math.min(ops[0].start + 1, count)
    const start = Math.max(1, focus - 3)
    const end = Math.min(count, focus + 5)
    return `${summary}\n\n编辑区域附近（行 ${start}-${end}）:\n${formatHashlineContent(newContent, start, end - start + 1)}`
  }
}

// ─── HashlineGrep ──────────────────────────────────────────────
export class HashlineGrepTool extends Tool {
  constructor() {
    super({
      name: 'HashlineGrep',
      description: '正则搜索文件或目录，最多返回 200 条。格式为「文件路径:行号:hash→内容」，其中「行号:hash」可直接用于 HashlineEdit。',
      input_schema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式' },
          path: { type: 'string', description: '搜索路径（文件或目录）' },
          include: { type: 'string', description: '文件名过滤（glob 模式，如 "*.mjs"）' },
        },
        required: ['pattern'],
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      maxResultSizeChars: 100_000,
      validateInput: ({ pattern }) => {
        if (typeof pattern !== 'string' || !pattern) return 'pattern 必须是非空字符串'
      },
    })
  }

  async execute(input, ctx = {}) {
    const root = resolve(ctx.cwd || process.cwd(), input.path || '.')
    let regex
    try { regex = new RegExp(input.pattern) } catch (e) { return `Invalid regex: ${e.message}` }
    const rows = []
    let more = false
    const { notices } = await scanTextFiles(root, { glob: input.include }, (full, content) => {
      const lines = splitFileLines(content)
      for (let i = 0; i < lines.length; i++) {
        if (!regex.test(lines[i])) continue
        if (rows.length === 200) {
          more = true
          return false
        }
        rows.push(`${full}:${generateAnchor(lines[i], i + 1)}→${lines[i]}`)
      }
    })
    if (more) rows.push('[已截断：只显示前 200 条匹配，请缩小 path 或 include 范围。]')
    return [...rows, ...notices].join('\n') || '没有找到匹配结果'
  }
}
