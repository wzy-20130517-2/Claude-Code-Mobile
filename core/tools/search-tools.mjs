// Claude Code Mobile - 搜索工具
import { Tool } from './tools.mjs'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { resolve, join, sep, relative } from 'node:path'

function globPath(root, full) {
  const path = relative(root, full)
  return sep === '/' ? path : path.replaceAll(sep, '/')
}

// ══════════════════════════════════════════════════════════════════════
//  防卡死约束（2026-09-27，实测触发）
// ══════════════════════════════════════════════════════════════════════
//
// 卡死证据：Glob({ path: home, pattern: '*capture*' }) 在 Termux 上
// 25 秒未完成，主线程被同步递归堵死，Ctrl+C 无效，spinner 冻结在
// 「Searching」。隔离子进程复现同样超时。
//
// 根因（两层）：
//   1. statSync 跟随符号链接 → 家目录下有 storage/shared → /storage/emulated/0
//      虽然 Termux 读不了 /sdcard/Android/data，但 73 个顶层条目 + 深层
//      树（Android/obb、DCIM、Download 等）也够它转几分钟。
//   2. readdirSync + statSync 全是同步调用，没有任何让出事件循环的机会，
//      332k 文件、59k 目录的遍历把所有异步回调（按键、spinner、网络）全堵死。
//
// 修法（三条一起上，缺一不可）：
//   a. 用 lstatSync 替代 statSync —— 不把符号链接当目录递归进去
//   b. 每扫 200 个条目 await setImmediate() 一次 —— 让事件循环喘口气
//   c. 条目数上限 + 已知慢目录跳过 —— 防止走到 /sdcard 里出不来

/** 最多扫描多少个文件系统条目（防止失控遍历） */
const MAX_WALK_ENTRIES = 3000
/**
 * 单页最多保留的结果条数，不包含 offset 跳过的记录。
 *
 * 【为什么需要】head_limit=0 表示「不限制」，但真命中几万条时，
 * 全量收集会把手机内存和模型上下文一起撑爆 —— 那不叫「不限制」，
 * 叫「卡死」。所以「不限制」的语义定为：不受 head_limit 约束，
 * 但仍受这个物理上限约束（远超默认 250，正常搜索碰不到）。
 */
const MAX_COLLECT_ROWS = 5000
/** 每扫多少个条目让出一次事件循环 */
const WALK_YIELD_EVERY = 200
/** 已知慢/大目录：绝对路径前缀匹配。不在这些目录下递归。 */
const SKIP_DIR_PREFIXES = [
  '/storage/emulated',       // Android 共享存储（FUSE，stat 慢）
  '/sdcard',                 // 同上
  '/proc',                   // 虚拟文件系统，无意义
  '/sys',
  '/dev',
]
/** 跳过不进入的目录名（ basename 精确匹配） */
const SKIP_DIR_NAMES = new Set([
  'node_modules', '__pycache__', '.git', '.svn', '.hg',
  'Android',  // /sdcard/Android 里面的 data/obb 动辄几万文件
])

/** 让出事件循环的辅助 */
const yieldLoop = () => new Promise(r => setImmediate(r))

/**
 * 受限异步遍历器：walk 目录树，但受控。
 * @param {string} root 起始目录（绝对路径）
 * @param {(fullPath: string, name: string, stat: import('node:fs').Stats) => boolean|void} visit
 *   返回 false 停止整个遍历。
 * @returns {Promise<{stopped: boolean, visited: number}>}
 */
async function walkBounded(root, visit) {
  let visited = 0
  const stack = [root]
  // ★ 2026-10-04 修复：root 自身位于「跳过前缀」下时，豁免该前缀。
  // 否则用户显式指定 /sdcard/... 作为搜索根时，第一个循环就 continue，
  // 永远返回空 —— 这是 Glob/Grep/CodeSearch 对默认工作区
  // （/sdcard/Download/claude-workspace）全部失效的根因（用户实测发现）。
  // 防卡死三件套不受影响：MAX_WALK_ENTRIES 上限、SKIP_DIR_NAMES、定期 yield 全部保留。
  const exempt = SKIP_DIR_PREFIXES.find(p => root === p || root.startsWith(p + '/'))
  while (stack.length > 0) {
    if (visited >= MAX_WALK_ENTRIES) return { stopped: true, visited }
    const dir = stack.pop()
    // 跳过已知慢/大目录（用户显式指定的 root 所在前缀除外）
    if (SKIP_DIR_PREFIXES.some(p => p !== exempt && (dir === p || dir.startsWith(p + '/')))) continue
    let entries
    try { entries = readdirSync(dir) } catch { continue }
    for (const e of entries) {
      if (visited >= MAX_WALK_ENTRIES) return { stopped: true, visited }
      if (e.startsWith('.')) continue
      const full = join(dir, e)
      // 用 lstatSync：不跟随符号链接，防止循环/大目录穿透
      let s; try { s = lstatSync(full) } catch { continue }
      const isDir = s.isDirectory()
      if (isDir && SKIP_DIR_NAMES.has(e)) continue
      visited++
      const cont = visit(full, e, s)
      if (cont === false) return { stopped: true, visited }
      if (isDir) stack.push(full)
      // 定期让出事件循环
      if (visited % WALK_YIELD_EVERY === 0) await yieldLoop()
    }
  }
  return { stopped: false, visited }
}

export class GlobTool extends Tool {
  constructor() {
    super({
      name: 'Glob',
      description: [
        'glob 模式查找文件（按文件名/路径匹配，不搜内容）。',
        '',
        '示例：',
        '  **/*.mjs             所有 .mjs 文件',
        '  core/**/*.test.mjs    core 下任意层级的测试文件',
        '  src/*.{js,ts}         src 顶层的 js 和 ts',
        '',
        '结果是**绝对路径**，按修改时间从新到旧排列（最近改过的在前）——',
        '排查「刚改过的文件」时直接看前几条即可，不用自己排序。',
        '上限 500 个，超出会明确标注已截断。',
        '',
        '要搜文件内容用 Grep，不要用 Glob 再逐个读。',
      ].join('\n'),
      input_schema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'glob 模式，如 "**/*.mjs"、"src/**/*.ts"' },
          path: {
            type: 'string',
            description: '搜索起点目录（默认当前目录）。'
              + 'DO NOT 传字符串 "undefined" 或 "null" —— 不需要就整个省略这个字段。',
          },
        },
        required: ['pattern'],
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      maxResultSizeChars: 100_000,
      validateInput: (input) => {
        const errors = []
        if (!input.pattern) errors.push('pattern is required')
        // 官方同款防护：模型常把「不传」写成字符串 "undefined"/"null"，
        // 那会被当成目录名去遍历，得到一个莫名的「no matches」。
        const badPath = ['undefined', 'null'].includes(String(input.path ?? '').trim().toLowerCase())
        if (badPath) errors.push('path 收到了字符串 "undefined"/"null"，请直接省略这个字段')
        return { valid: errors.length === 0, errors }
      },
    })
  }
  async execute(input, ctx = {}) {
    const root = resolve(ctx.cwd || process.cwd(), input.path || '.')
    const pattern = globToRegExp(input.pattern)
    const results = []
    const { stopped } = await walkBounded(root, (full, name, stat) => {
      if (pattern.test(globPath(root, full))) results.push({ full, mtime: stat.mtimeMs })
    })
    results.sort((a, b) => b.mtime - a.mtime)
    const rows = results.slice(0, 500).map(entry => entry.full)
    if (results.length > 500) rows.push(`[已截断：扫描范围内匹配 ${results.length} 条，只显示最近修改的 500 条]`)
    if (stopped) rows.push(`[已达 ${MAX_WALK_ENTRIES} 条目上限，扫描已截断。请缩小 path 范围。]`)
    return rows.join('\n') || '(no matches)'
  }
}

// 指定单文件时直接搜索；目录扫描先过滤再读内容。visit 返回 false 时整棵树停止。
export async function scanTextFiles(root, { glob, include, typeFilter }, visit) {
  let stat
  try { stat = lstatSync(root) } catch (e) { throw new Error(`无法访问搜索路径 ${root}：${e.message}`) }
  if (stat.isFile()) {
    visit(root, readFileSync(root, 'utf8'))
    return { isFile: true, notices: [] }
  }
  const pattern = glob ? globToRegExp(glob) : null
  const matchPath = glob?.includes('/')
  let skippedLarge = 0
  let complete = true
  const { stopped } = await walkBounded(root, (full, name, entry) => {
    if (!entry.isFile() || (typeFilter && !typeFilter.test(name))) return
    if ((pattern || include) && !pattern?.test(matchPath ? globPath(root, full) : name) && !include?.test(name)) return
    if (entry.size > 5 * 1024 * 1024) { skippedLarge++; return }
    let content
    try { content = readFileSync(full, 'utf8') } catch { return }
    complete = visit(full, content) !== false
    return complete
  })
  const notices = []
  if (stopped && complete) notices.push(`[已达 ${MAX_WALK_ENTRIES} 条目上限，扫描已截断。请缩小 path 范围。]`)
  if (skippedLarge) notices.push(`[跳过了 ${skippedLarge} 个 >5MB 的大文件。请直接指定文件路径搜索。]`)
  return { isFile: false, notices }
}

export class GrepTool extends Tool {
  constructor() {
    super({
      name: 'Grep',
      description: [
        '正则搜索文件内容（ripgrep 风格）。',
        '',
        '输出模式（output_mode）：',
        '  files_with_matches（默认）— 只列文件路径',
        '  content — 显示匹配行（可配合 -A/-B/-C 或 context 看上下文）',
        '  count — 只显示每个文件的匹配数',
        '',
        '示例：',
        '  pattern="function\\\\s+\\\\w+" path="core/" output_mode="content" -n=true',
        '  pattern="TODO" glob="*.mjs" output_mode="files_with_matches"',
        '  pattern="error" type="js" output_mode="count"',
      ].join('\n'),
      input_schema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要搜索的正则表达式' },
          path: {
            type: 'string',
            description: '搜索的文件或目录（默认当前目录）。'
              + 'DO NOT 传字符串 "undefined" 或 "null" —— 不需要就整个省略这个字段。',
          },
          // ── 官方字段（对齐 claude.js:945509 的 schema）───────────────
          glob: { type: 'string', description: '按文件名过滤的 glob，如 "*.js"、"**/*.tsx"、"*.{js,ts}"' },
          type: { type: 'string', description: '按文件类型过滤（ripgrep --type），如 js / ts / py / rust / go / md / json' },
          output_mode: {
            type: 'string',
            enum: ['content', 'files_with_matches', 'count'],
            description: '输出模式，默认 files_with_matches（只列文件）',
          },
          multiline: { type: 'boolean', description: '多行模式：pattern 里的 . 可以跨行匹配（默认 false）' },
          // 官方原文：'Limit output to first N lines/entries, equivalent to "| head -N".
          // Works across all output modes ... Defaults to 250 when unspecified.
          // Pass 0 for unlimited (use sparingly — large result sets waste context).'
          head_limit: {
            type: 'number',
            description: '只返回前 N 条结果，等价 "| head -N"，三种 output_mode 都生效。'
              + '默认 250；传 0 取消默认限制，单页最多 5000 条，超出可用 offset 翻页。',
            default: 250,
          },
          offset: {
            type: 'number',
            description: '跳过前 N 条，等价 "| tail -n +N | head -N"，三种 output_mode 都生效。默认 0。',
          },
          context: { type: 'number', description: '匹配行前后各显示 N 行（等价 -C N）' },
          // ── CCM 原有的 rg 直通参数（保留，不与官方字段冲突）──
          include: { type: 'string', description: '【兼容旧写法，优先用 glob】文件名过滤正则' },
          '-A': { type: 'number', description: '匹配行之后显示 N 行（after context）' },
          '-B': { type: 'number', description: '匹配行之前显示 N 行（before context）' },
          '-C': { type: 'number', description: '匹配行前后各显示 N 行（等价 context）' },
          '-i': { type: 'boolean', description: '忽略大小写' },
          '-n': { type: 'boolean', description: '显示行号（默认已显示，传 false 可关掉）' },
          '-o': { type: 'boolean', description: '只输出匹配到的片段，不输出整行' },
        },
        required: ['pattern'],
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      // 与 Glob / CodeSearch 保持同一量级（三者都是只读检索工具）。
      // Grep 自身有 head_limit 默认 250 兜底，不会因为上限放开而失控。
      maxResultSizeChars: 100_000,
      validateInput: (input) => {
        const errors = []
        if (!input.pattern) errors.push('pattern is required')
        // 官方同款防护：模型常把「不传」写成字符串 "undefined"/"null"
        const badPath = ['undefined', 'null'].includes(String(input.path ?? '').trim().toLowerCase())
        if (badPath) errors.push('path 收到了字符串 "undefined"/"null"，请直接省略这个字段')
        if (input.output_mode !== undefined && input.output_mode !== null
          && !['content', 'files_with_matches', 'count'].includes(input.output_mode)) {
          errors.push('output_mode 只能是 content / files_with_matches / count')
        }
        for (const key of ['head_limit', 'offset', 'context', '-A', '-B', '-C']) {
          if (input[key] == null) continue
          const n = Number(input[key])
          if (!Number.isSafeInteger(n) || n < 0) errors.push(`${key} 必须是非负整数`)
        }
        return { valid: errors.length === 0, errors }
      },
    })
  }
  async execute(input, ctx = {}) {
    const root = resolve(ctx.cwd || process.cwd(), input.path || '.')
    // -i 走 RegExp 的 i 标志，而不是往 pattern 里塞 (?i) —— 后者在
    // 已经带了分组/内联标志时会报错。
    const flags = input['-i'] ? 'i' : ''
    // multiline：官方语义是「. 可以跨行」。用 s 标志实现（dotAll）。
    // 注意 JS 的 s 只影响 `.`，不会让 ^/$ 跨行 —— 与 rg 的 --multiline 行为一致。
    const flagStr = flags + (input.multiline ? 's' : '')
    let r
    try { r = new RegExp(input.pattern, flagStr) } catch (e) { return `Invalid regex: ${e.message}` }
    const rGlobal = input.multiline || input['-o'] ? new RegExp(r, flagStr + 'g') : null

    // 上下文行数：官方 context 优先，其次 CCM 原有的 -B/-C/-A
    const ctxN = input.context !== undefined && input.context !== null ? Number(input.context) : null
    const before = ctxN !== null ? ctxN : (Number(input['-B'] ?? input['-C'] ?? 0) || 0)
    const after = ctxN !== null ? ctxN : (Number(input['-A'] ?? input['-C'] ?? 0) || 0)
    const wantLineNo = input['-n'] !== false   // 默认 true
    const onlyMatch = !!input['-o']
    // 输出模式：默认 files_with_matches（对齐官方）
    const mode = input.output_mode || 'files_with_matches'
    // 多行模式必须整文件匹配，逐行 search 没有意义 —— 走单独路径
    const wantMultiline = !!input.multiline

    const off = Number(input.offset ?? 0)
    const pageLimit = Math.min(Number(input.head_limit ?? 250) || MAX_COLLECT_ROWS, MAX_COLLECT_ROWS)
    const page = []
    let seen = 0
    let more = false
    // offset 不占本页的内存配额；多看到一条只能证明还有下一页，不能推断总数。
    const emit = row => {
      if (++seen <= off) return true
      if (page.length >= pageLimit) {
        more = true
        return false
      }
      page.push(row)
      return true
    }
    // 文件过滤：glob（官方）与 include（CCM 旧）都能用，任一命中即通过
    let include = null
    if (input.include) {
      try { include = new RegExp(input.include) } catch (e) { return `Invalid include regex: ${e.message}` }
    }
    const type = String(input.type || '').toLowerCase()
    const typeFilter = Object.hasOwn(TYPE_GLOBS, type) ? TYPE_GLOBS[type] : null

    const searchFile = (full, content) => {
      if (wantMultiline) {
        if (mode === 'files_with_matches') {
          if (r.test(content)) emit(full)
          return
        }
        let count = 0
        let lineNo = 1
        let nextBreak = wantLineNo && mode === 'content' ? content.indexOf('\n') : -1
        for (const m of content.matchAll(rGlobal)) {
          if (mode === 'count') { count++; continue }
          while (nextBreak !== -1 && nextBreak < m.index) {
            lineNo++
            nextBreak = content.indexOf('\n', nextBreak + 1)
          }
          const ln = wantLineNo ? `:${lineNo}` : ''
          if (!emit(`${full}${ln}:${m[0].replace(/\r?\n/g, '\\n')}`)) return
        }
        if (count) emit(`${full}:${count}`)
        return
      }

      const lines = content.split(/\r?\n/)
      if (lines.at(-1) === '') lines.pop()
      if (mode === 'files_with_matches') {
        if (lines.some(line => r.test(line))) emit(full)
        return
      }
      if (mode === 'count') {
        let count = 0
        for (const line of lines) if (r.test(line)) count++
        if (count) emit(`${full}:${count}`)
        return
      }

      const withContext = before > 0 || after > 0
      const prefix = i => wantLineNo ? `${full}:${i + 1}` : full
      const emitContext = i => emit(`${prefix(i)}-${lines[i]}`)
      // 下一条命中可能落在上一条的后文中，不能提前把它标成上下文。
      let lastShown = -1
      let afterEnd = -1
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (!r.test(line)) {
          if (i > afterEnd) continue
          if (!emitContext(i)) return
        } else {
          if (withContext) {
            const start = Math.max(0, i - before)
            if (seen && (lastShown < 0 || start > lastShown + 1) && !emit('--')) return
            for (let j = Math.max(start, lastShown + 1); j < i; j++) {
              if (!emitContext(j)) return
            }
            afterEnd = i + after
          }
          if (onlyMatch) {
            for (const m of line.matchAll(rGlobal)) {
              if (!emit(`${prefix(i)}:${m[0]}`)) return
            }
          } else if (!emit(`${prefix(i)}:${line}`)) return
        }
        lastShown = i
      }
    }

    const { isFile, notices } = await scanTextFiles(root, { glob: input.glob, include, typeFilter }, (full, content) => {
      searchFile(full, content)
      return !more
    })

    let result = page.join('\n') || '(no matches)'
    if (more) {
      result += `\n[已截断：显示第 ${off + 1}-${off + page.length} 条。用 offset=${off + page.length} 看下一页]`
    } else if (off > 0) {
      result += `\n[已跳过前 ${Math.min(off, seen)} 条，扫描范围内共 ${seen} 条]`
    }
    if (type && !typeFilter && !isFile) notices.push(`[不支持 type=${input.type}，未按文件类型过滤]`)
    return [result, ...notices].join('\n')
  }
}

/**
 * glob → RegExp。只支持 ripgrep 常用的三种形态：
 *   *.js         同目录下任意 .js（**不跨目录**，与 rg 一致）
 *   **\/*.tsx     跨任意层级
 *   *.{js,ts}    花括号展开
 * 其它高级语法（字符类、取反）按字面处理 —— 猜错比不支持更糟。
 *
 * 花括号内外共用一次转义，防止 test.js 里的点被转义两次。
 */
function globToRegExp(glob) {
  const part = text => text.replace(/\*\*\/|\*\*|[.*+?^${}()|[\]\\]/g, token => {
    if (token === '**/') return '(?:.*/)?'
    if (token === '**') return '.*'
    if (token === '*') return '[^/]*'
    if (token === '?') return '[^/]'
    return '\\' + token
  })
  const parts = String(glob).replace(/^\.\//, '').split(/(\{[^{}]*,[^{}]*\})/)
  const source = parts.map((text, i) => i % 2
    ? `(?:${text.slice(1, -1).split(',').map(part).join('|')})`
    : part(text)).join('')
  return new RegExp(`^${source}$`, 'su')
}

/**
 * ripgrep 的 --type 到文件后缀的映射（常用子集）。
 *
 * 【为什么只做常用子集】rg 内置 200+ 类型，全量搬过来要几百行，而实际
 * 搜索里 js/ts/py/go/rust/java 等十几种覆盖了 95% 场景。没收录的类型
 * 会退化成「不过滤」并给出提示，而不是静默返回空结果。
 */
const TYPE_GLOBS = {
  js: /\.(js|mjs|cjs|jsx)$/i,
  ts: /\.(ts|mts|cts|tsx)$/i,
  py: /\.pyi?$/i,
  rust: /\.rs$/i,
  rs: /\.rs$/i,
  go: /\.go$/i,
  java: /\.java$/i,
  kotlin: /\.kts?$/i,
  kt: /\.kts?$/i,
  c: /\.(c|h)$/i,
  cpp: /\.(cc|cpp|cxx|hpp|hh|hxx)$/i,
  cs: /\.cs$/i,
  rb: /\.rb$/i,
  ruby: /\.rb$/i,
  php: /\.php$/i,
  swift: /\.swift$/i,
  md: /\.(md|markdown)$/i,
  json: /\.json$/i,
  yaml: /\.(ya?ml)$/i,
  yml: /\.(ya?ml)$/i,
  toml: /\.toml$/i,
  html: /\.html?$/i,
  css: /\.css$/i,
  scss: /\.scss$/i,
  sh: /\.(sh|bash|zsh)$/i,
  sql: /\.sql$/i,
  xml: /\.xml$/i,
}

const codeTypes = [...new Set(Object.values(TYPE_GLOBS))]

function keywordPattern(word) {
  // JS 的 \b 不认识中文标识符、$ 和组合字符。
  const left = /^[$\p{ID_Continue}]/u.test(word) ? '(?<![$\\p{ID_Continue}])' : ''
  const right = /[$\p{ID_Continue}]$/u.test(word) ? '(?![$\\p{ID_Continue}])' : ''
  const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(left + literal + right, 'iu')
}

export class CodeSearchTool extends Tool {
  constructor() {
    super({
      name: 'CodeSearch',
      description: '关键词符号搜索：用空格分隔的关键词全词匹配符号、函数、变量名（比 Grep 更适合"找那个函数叫什么"）',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词（支持空格分隔多个词，全部匹配才命中）' },
          path: { type: 'string', description: '限定目录（默认当前目录）' },
          include: { type: 'string', description: '文件名过滤正则（如 \\.mjs$）' },
          limit: { type: 'number', description: '返回条数上限（默认 50）' },
        },
        required: ['query'],
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      // 与 Glob / Grep 保持同一量级（三者都是只读检索工具）。
      maxResultSizeChars: 100_000,
      validateInput: (input) => {
        const errors = []
        if (typeof input.query !== 'string' || !input.query.trim()) errors.push('query is required')
        return { valid: errors.length === 0, errors }
      },
    })
  }

  async execute(input, ctx = {}) {
    const root = resolve(ctx.cwd || process.cwd(), input.path || '.')
    const query = String(input.query ?? '').split(/\s+/).filter(Boolean).map(keywordPattern)
    if (!query.length) return 'query is required'
    const limit = Math.max(1, Math.min(200, Number(input.limit) || 50))
    let fileFilter = null
    if (input.include) {
      try { fileFilter = new RegExp(input.include) } catch (e) { return `Invalid include regex: ${e.message}` }
    }

    const results = []
    let skippedLarge = 0
    const searchFile = (full, name, stat) => {
      if (fileFilter ? !fileFilter.test(name) : stat && !codeTypes.some(type => type.test(name))) return
      if (stat && stat.size > 5 * 1024 * 1024) { skippedLarge++; return }
      let content; try { content = readFileSync(full, 'utf-8') } catch { return }
      const srcLines = content.split('\n')
      for (let i = 0; i < srcLines.length; i++) {
        if (results.length >= limit) return
        const line = srcLines[i]
        const hit = query.every(q => q.test(line))
        if (hit) {
          results.push(`${full}:${i + 1}:${line.trim().slice(0, 200)}`)
        }
      }
    }

    let isFile = false
    try { isFile = lstatSync(root).isFile() } catch { /* 不存在，交给 walk */ }

    if (isFile) {
      searchFile(root, root.split(sep).pop() || root)
    } else {
      const { stopped } = await walkBounded(root, (full, name, stat) => {
        if (!stat.isFile()) return
        searchFile(full, name, stat)
        if (results.length >= limit) return false
      })
      if (stopped && results.length < limit) results.push(`[已达 ${MAX_WALK_ENTRIES} 条目上限，扫描已截断。请缩小 path 范围。]`)
      if (skippedLarge) results.push(`[跳过了 ${skippedLarge} 个 >5MB 的大文件。请直接指定文件路径搜索。]`)
    }

    return results.join('\n') || '(no matches)'
  }
}
