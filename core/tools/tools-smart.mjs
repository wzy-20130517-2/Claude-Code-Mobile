// Claude Code Mobile - 智能工作流工具集（对标 Claude Code 原版扩展）
// ApplyPatch / Test / Diagnostics / RepoMap / Symbols / SafeRename
// 设计原则：全部本地执行（不消耗 API）、复用 undo/trash/LSP 链路、失败不写盘

import { Tool } from './tools.mjs'
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, renameSync, mkdirSync, unlinkSync, chmodSync, realpathSync, lstatSync } from 'node:fs'
import { resolve, join, dirname, basename, relative, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { parsePatch, applyPatch } from 'diff'
import { backupBeforeOverwrite, backupToTrash } from '../session/trash.mjs'
import { atomicWrite } from '../infra/atomic.mjs'
import { checkIsolation } from '../infra/isolation.mjs'
import { buildRepoMap, scanRepo, rankTags } from './repo-map.mjs'
import { lspManager } from './lsp.mjs'

// ─── 帮助函数 ───────────────────────────────────────────────

// 路径安全：目标必须在当前目录内（防路径穿越）
function safeResolve(base, target) {
  const root = resolve(base)
  const full = resolve(base, target)
  if (full === root || !full.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error(`路径越界: ${target}（只能操作 ${root} 内的文件）`)
  }
  return full
}

function runCmd(command, args, { cwd, timeout = 60000, signal } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('Interrupted'))
  return new Promise((resolvePromise, reject) => {
    const grouped = process.platform !== 'win32'
    const android = process.platform === 'android'
    const stop = () => {
      if (grouped && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); return } catch {}
      }
      try { child.kill('SIGKILL') } catch {}
    }
    // Android 的 detached 不创建独立进程组，必须显式执行 setsid。
    const child = execFile(android ? 'setsid' : command, android ? [command, ...args] : args, {
      cwd: cwd || process.cwd(),
      timeout,
      detached: grouped && !android,
      killSignal: 'SIGKILL',
      maxBuffer: 10 * 1024 * 1024,
      env: process.env,
    }, (err, stdout, stderr) => {
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) {
        reject(new Error('Interrupted'))
        return
      }
      resolvePromise({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : null,
      })
    })
    child.once('exit', stop)
    if (signal) {
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
    }
  })
}

// ─── 1. ApplyPatch：应用 unified diff ────────────────────────
// 支持 git 风格 patch（diff --git / --- / +++ / @@ hunk），多文件原子应用
// 失败时不写任何文件；成功前对每个目标文件保存 undo 快照

export class ApplyPatchTool extends Tool {
  constructor(undoStore) {
    super({
      name: 'ApplyPatch',
      description: '应用 unified diff（git diff 格式）到多个文件。原子操作：任一文件解析/应用失败则全部不改。支持新增/删除/修改文件。比多个 Edit 更适合大改动，由模型一次性生成完整 patch。',
      input_schema: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: 'unified diff 文本（git diff 输出格式，含 diff --git / --- / +++ / @@ hunk）' },
          base_path: { type: 'string', description: 'patch 内相对路径的基准目录（默认当前工作目录）' },
          backup_note: { type: 'string', description: '（可选）这次修改的目的，写进回收站备份名' },
        },
        required: ['patch'],
      },
      isDestructive: () => true,
      isConcurrencySafe: () => false,
      maxResultSizeChars: 5000,
      validateInput: (input) => {
        const errors = []
        if (!input.patch || typeof input.patch !== 'string') errors.push('patch is required (unified diff string)')
        return { valid: errors.length === 0, errors }
      },
    })
    this.undoStore = undoStore
  }

  async execute(input, ctx = {}) {
    const base = resolve(ctx.cwd || process.cwd(), input.base_path || '.')
    const files = parsePatch(input.patch, { strict: true })
    if (files.length === 0) throw new Error('patch 中未找到 diff --git 段，请提供完整 git diff 格式')

    const applied = []
    const writeList = []
    const targets = new Set()
    for (const fp of files) {
      if (!fp.isGit || !fp.oldFileName || !fp.newFileName) throw new Error('patch 必须包含完整的 git diff 文件头')
      if (fp.isBinary || fp.isRename || (fp.oldMode && !fp.isDelete) || (fp.newMode && !fp.isCreate)) throw new Error('暂不支持二进制、重命名或权限变更 patch')
      const creating = fp.isCreate || fp.oldFileName === '/dev/null'
      const deleting = fp.isDelete || fp.newFileName === '/dev/null'
      const path = (deleting ? fp.oldFileName : fp.newFileName).replace(/^[ab]\//, '')
      const oldPath = creating ? path : fp.oldFileName.replace(/^[ab]\//, '')
      if (oldPath !== path || !path || path === '/dev/null') throw new Error(`不支持重命名或无效路径：${oldPath} → ${path}`)
      const abs = safeResolve(base, path)
      let ancestor = abs
      while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor)
      const target = safeResolve(realpathSync(base), join(realpathSync(ancestor), relative(ancestor, abs)))
      if (targets.has(target)) throw new Error(`同一个文件在 patch 中出现多次：${path}`)
      targets.add(target)
      const stat = lstatSync(abs, { throwIfNoEntry: false })
      if (stat && !stat.isFile()) throw new Error(`补丁只能操作普通文件：${path}`)
      if (creating && fp.newMode && !/^100[0-7]{3}$/.test(fp.newMode)) throw new Error(`不支持的新文件类型：${path}`)
      const existed = !!stat
      if (creating && existed) throw new Error(`新文件已存在：${path}`)
      if (!creating && !existed) throw new Error(`待修改文件不存在：${path}`)
      const oldContent = existed ? readFileSync(abs, 'utf-8') : null
      if ((!fp.hunks.length && !creating && !deleting) || fp.hunks.some(h => !Number.isInteger(h.oldStart) || !Number.isInteger(h.newStart))) throw new Error(`补丁没有有效的 hunk：${path}`)
      const newContent = applyPatch(oldContent ?? '', fp)
      if (newContent === false || (deleting && newContent !== '')) throw new Error(`补丁上下文不匹配：${path}`)
      const createMode = creating && fp.newMode ? parseInt(fp.newMode, 8) & 0o777 : undefined
      writeList.push({ abs, newContent, existed, oldContent, path, deleting, createMode })
      applied.push(`${deleting ? '删除' : existed ? '修改' : '新建'} ${path}`)
    }

    // 写盘阶段：两阶段提交（prepare → commit）
    //
    // 【为什么不能直接循环 atomicWrite】atomicWrite 只保证「单个文件」原子，
    // 批次里第 N 个失败时前 N-1 个已经落盘且没有回滚，
    // 与工具描述承诺的「任一文件失败则全部不改」不符（多文件 patch 会写出半套改动）。
    //
    // 阶段一：所有文件都写成 .tmp（不碰目标路径）。任一失败 → 清理全部 tmp，原文件零改动。
    // 阶段二：全部 tmp 就位后再逐个 rename。rename 是同目录内的原子操作，
    //         走到这一步基本只会因权限/磁盘满失败；万一中途失败，用已保存的
    //         oldContent 把已 rename 的文件回滚，尽最大努力恢复。
    const staged = []   // { abs, tmp, existed, oldContent }
    try {
      for (const w of writeList) {
        const tmp = w.deleting ? null : `${w.abs}.applypatch-${process.pid}-${Date.now().toString(36)}`
        const mode = w.existed ? statSync(w.abs).mode : w.createMode
        staged.push({ ...w, tmp, mode })
        if (tmp) {
          mkdirSync(dirname(w.abs), { recursive: true })
          writeFileSync(tmp, w.newContent, { encoding: 'utf-8', mode })
          if (mode !== undefined) chmodSync(tmp, mode)
        }
      }
    } catch (e) {
      for (const s of staged) { try { unlinkSync(s.tmp) } catch {} }
      throw new Error(`ApplyPatch 准备阶段失败，未改动任何文件：${e.message}`)
    }

    const committed = []
    const commit = () => {
      for (const s of staged) {
        if (s.deleting) unlinkSync(s.abs)
        else renameSync(s.tmp, s.abs)
        committed.push(s)
      }
    }
    try {
      for (const w of staged) {
        if (!w.existed) continue
        if (w.deleting) backupToTrash(w.abs, input.backup_note || '')
        else backupBeforeOverwrite(w.abs, w.newContent, input.backup_note || '')
      }
      if (this.undoStore) this.undoStore.saveBatch(staged, input.backup_note, commit)
      else commit()
    } catch (e) {
      if (!committed.length) throw new Error(`ApplyPatch 备份阶段失败或提交未开始，未改动任何文件：${e.message}`)
      const failed = []
      for (const c of committed.reverse()) {
        try {
          if (c.existed) {
            atomicWrite(c.abs, c.oldContent)
            chmodSync(c.abs, c.mode)
          } else unlinkSync(c.abs)
        } catch (err) { failed.push(`${c.path}：${err.message}`) }
      }
      const status = failed.length ? `以下文件未能恢复：${failed.join('；')}` : '已回滚'
      throw new Error(`ApplyPatch 提交阶段失败：${e.message}；${status}`)
    } finally {
      for (const s of staged) { try { if (s.tmp) unlinkSync(s.tmp) } catch {} }
    }

    return `ApplyPatch 完成：${applied.join('；')}\n已写 ${committed.length} 个文件`
  }
}

// ─── 2. Test：运行测试/检查命令 ─────────────────────────────
// 优先读 package.json scripts；也可直接给命令

export class TestTool extends Tool {
  constructor() {
    super({
      name: 'Test',
      description: '运行测试或检查命令（npm test / node --check / 自定义命令）。默认运行 package.json 的 test 脚本；可指定 script 名或自定义命令字符串。返回结构化结果（退出码、stdout/stderr）。',
      input_schema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '自定义命令（如 "node tests/xxx.mjs"）；不传则用 script 参数' },
          script: { type: 'string', description: 'package.json scripts 里的名字（如 "test"、"check:web"）' },
          cwd: { type: 'string', description: '工作目录（默认当前）' },
          timeout: { type: 'number', description: '超时 ms（默认 60000）' },
        },
      },
      isReadOnly: () => false,
      isConcurrencySafe: () => false,
      maxResultSizeChars: 8000,
    })
  }

  async execute(input, ctx = {}) {
    const cwd = resolve(ctx.cwd || process.cwd(), input.cwd || '.')
    const pkgPath = join(cwd, 'package.json')
    let pkg = null
    try { pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) } catch {}

    let command, args = []
    if (input.command) {
      command = process.env.PREFIX ? `${process.env.PREFIX}/bin/sh` : '/bin/sh'
      args = ['-c', input.command]
    } else if (input.script && !pkg?.scripts?.[input.script]) {
      return `package.json 中没有 script "${input.script}"。可用: ${Object.keys(pkg?.scripts || {}).join(', ') || '(无)'}`
    } else if (input.script || pkg?.scripts?.test) {
      command = 'npm'
      args = ['run', input.script || 'test']
    } else {
      return '未找到 test script，请显式传 command 或 script。'
    }

    if (ctx.isolation) {
      const script = input.script || 'test'
      const source = input.command || [pkg.scripts[`pre${script}`], pkg.scripts[script], pkg.scripts[`post${script}`]].filter(Boolean).join('\n')
      const isolation = checkIsolation({ toolName: 'Bash', input: { command: source }, cwd, scope: ctx.isolation })
      if (!isolation.ok) throw new Error(isolation.message)
    }
    const result = await runCmd(command, args, { cwd, timeout: input.timeout || 60000, signal: ctx.signal })
    const summary = [
      `Test 结果: ${result.ok ? '✅ 通过' : `❌ 失败 (exit ${result.code})`}`,
      `命令: ${command} ${args.join(' ')}`,
      `目录: ${cwd}`,
    ]
    const output = (result.stdout || '').trim()
    const errOut = (result.stderr || '').trim()
    if (output) summary.push(`\n--- stdout ---\n${output.slice(-4000)}`)
    if (errOut) summary.push(`\n--- stderr ---\n${errOut.slice(-4000)}`)
    if (!result.ok && result.error) summary.push(`\n错误: ${result.error}`)
    return summary.join('\n')
  }
}

// ─── 3. Diagnostics：代码诊断 ────────────────────────────────
// 走 LSP（js/ts/py），非支持类型用 node --check

export class DiagnosticsTool extends Tool {
  constructor() {
    super({
      name: 'Diagnostics',
      description: '获取文件的代码诊断（语法/类型错误）。支持 .js/.ts/.jsx/.mjs/.cjs/.py 走 LSP；其他文件可用 check_only 选项跑 node --check。适合修改代码后自证无错。',
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: '要诊断的文件' },
          check_only: { type: 'boolean', description: 'true 时跳过 LSP 直接 node --check（更快，只查语法）' },
        },
        required: ['file_path'],
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => false,  // LSP 内部有状态，避免并发
      maxResultSizeChars: 10000,
      validateInput: (input) => {
        const errors = []
        if (!input.file_path) errors.push('file_path is required')
        return { valid: errors.length === 0, errors }
      },
    })
  }

  async execute(input, ctx = {}) {
    const abs = resolve(ctx.cwd || process.cwd(), input.file_path)
    if (!existsSync(abs)) return `文件不存在: ${abs}`

    // 纯语法检查（node --check）
    if (input.check_only && abs.endsWith('.mjs') || input.check_only && abs.endsWith('.js')) {
      const result = await runCmd(process.execPath, ['--check', abs], { timeout: 30000 })
      return result.ok
        ? `✅ ${input.file_path} 语法通过`
        : `❌ ${input.file_path} 语法错误:\n${(result.stderr || '').slice(-2000)}`
    }

    // LSP 诊断
    const result = await lspManager.run(abs, 'diagnostic', {}, ctx.cwd || process.cwd())
    if (result?.error) return `LSP 失败: ${result.error}`
    if (!Array.isArray(result) || result.length === 0) return `✅ ${input.file_path} 无诊断错误`
    return result.map(d => {
      const sev = { 1: 'ERROR', 2: 'WARN', 3: 'INFO', 4: 'HINT' }[d.severity] || 'MSG'
      const start = d.range?.start || { line: 0, character: 0 }
      return `[${sev}] ${start.line + 1}:${start.character + 1} ${d.message}${d.source ? ` (${d.source})` : ''}`
    }).join('\n')
  }
}

// ─── 4. RepoMap：仓库结构地图 ────────────────────────────────
// 复用 core/repo-map.mjs 的 Aider PageRank 简化版

export class RepoMapTool extends Tool {
  constructor() {
    super({
      name: 'RepoMap',
      description: '生成代码库结构地图（函数/类/常量定义，按引用频次排序）。用于快速了解项目，比全量 Glob+Read 更省 token。',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '仓库目录（默认当前）' },
          max_tags: { type: 'number', description: '最多显示多少标签（默认 60）' },
          max_chars: { type: 'number', description: '输出字符上限（默认 4000）' },
        },
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      maxResultSizeChars: 8000,
    })
  }
  async execute(input, ctx = {}) {
    const dir = resolve(ctx.cwd || process.cwd(), input.path || '.')
    if (!existsSync(dir)) return `目录不存在: ${dir}`
    return buildRepoMap(dir, {
      maxTags: input.max_tags || 60,
      maxChars: input.max_chars || 4000,
      signal: ctx.signal,
    })
  }
}

// ─── 5. Symbols：符号索引（支持类型过滤 + 定位） ──────────────
// 比 RepoMap 更全：给出符号名、类型、文件、行号

export class SymbolsTool extends Tool {
  constructor() {
    super({
      name: 'Symbols',
      description: '列出代码库中的符号（类/函数/常量/接口/类型），可按名称关键词过滤。返回 文件:行号 符号名 (类型) — 可直接用 Read 定位。',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录（默认当前）' },
          keyword: { type: 'string', description: '按符号名关键词过滤（如 "api"、"tool"）' },
          limit: { type: 'number', description: '最多返回多少（默认 80）' },
        },
      },
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      maxResultSizeChars: 10000,
    })
  }
  async execute(input, ctx = {}) {
    const dir = resolve(ctx.cwd || process.cwd(), input.path || '.')
    if (!existsSync(dir)) return `目录不存在: ${dir}`
    const { tags, files, contents, truncated } = await scanRepo(dir, { signal: ctx.signal })
    const keyword = (input.keyword || '').toLowerCase()
    const ranked = (await rankTags(tags, files, contents, { signal: ctx.signal }))
      .filter(t => !keyword || t.name.toLowerCase().includes(keyword))
    const limit = Math.min(input.limit || 80, 300)
    if (ranked.length === 0) return keyword ? `没有匹配 "${input.keyword}" 的符号` : '没有找到符号'
    const out = ranked.slice(0, limit).map(t => {
      const rel = relative(dir, t.file)
      return `${rel}:${t.line} ${t.name} (refs:${t.refs})`
    })
    const tail = ranked.length > limit ? `\n... 其余 ${ranked.length - limit} 个省略` : ''
    const capped = truncated ? '\n... 扫描因文件数或总大小上限提前结束' : ''
    return out.join('\n') + tail + capped
  }
}

// ─── 6. SafeRename：安全重命名（先找引用 + 预览） ─────────────
// 只做文本级引用替换（同一目录下简单标识符重命名），不跨文件黑魔法；
// 提供 dry_run 预览，确认后才写盘。

export class SafeRenameTool extends Tool {
  constructor(undoStore) {
    super({
      name: 'SafeRename',
      description: '安全重命名文件/目录内的标识符。先扫描引用并给出预览（dry_run=true 只预览不改），确认后原子替换所有出现。',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '扫描目录（默认当前）' },
          from: { type: 'string', description: '旧名称（标识符/文件名片段）' },
          to: { type: 'string', description: '新名称' },
          include: { type: 'string', description: '文件名过滤正则（如 \\.mjs$）' },
          dry_run: { type: 'boolean', description: 'true=只预览不修改' },
          backup_note: { type: 'string', description: '（可选）修改说明，写进回收站' },
        },
        required: ['from', 'to'],
      },
      isDestructive: () => true,
      isConcurrencySafe: () => false,
      maxResultSizeChars: 8000,
      validateInput: (input) => {
        const errors = []
        if (!input.from) errors.push('from is required')
        if (!input.to) errors.push('to is required')
        if (input.from === input.to) errors.push('from 与 to 相同')
        return { valid: errors.length === 0, errors }
      },
    })
    this.undoStore = undoStore
  }

  async execute(input, ctx = {}) {
    const dir = resolve(ctx.cwd || process.cwd(), input.path || '.')
    if (!existsSync(dir)) return `目录不存在: ${dir}`
    const from = input.from
    const to = input.to
    const includeRe = input.include ? new RegExp(input.include) : null

    // 收集候选文件（源码文件）
    const candidates = []
    const walk = (d) => {
      let entries; try { entries = readdirSync(d) } catch { return }
      for (const e of entries) {
        if (e.startsWith('.') || e === 'node_modules' || e === '.git') continue
        const full = join(d, e)
        let s; try { s = lstatSync(full) } catch { continue }
        if (s.isDirectory()) { walk(full); continue }
        if (!s.isFile()) continue
        if (!/\.(mjs|js|ts|jsx|tsx|py|json|md|html|css)$/i.test(e)) continue
        if (includeRe && !includeRe.test(e)) continue
        candidates.push(full)
      }
    }
    walk(dir)

    // 扫描引用
    const refs = []
    for (const f of candidates) {
      let content; try { content = readFileSync(f, 'utf-8') } catch { continue }
      if (!content.includes(from)) continue
      const count = content.split(from).length - 1
      // 预览用：记下前几处命中的行号和该行内容（截断），模型 dry_run 时能判断
      // 「要改的是不是这些位置」—— 只有文件数+计数看不出改的是哪一行。
      const lines = []
      if (input.dry_run) {
        const ls = content.split('\n')
        for (let i = 0; i < ls.length && lines.length < 3; i++) {
          if (ls[i].includes(from)) lines.push({ line: i + 1, text: ls[i].trim().slice(0, 80) })
        }
      }
      refs.push({ file: f, count, rel: relative(dir, f), lines })
    }
    if (refs.length === 0) return `未找到 "${from}" 的引用（目录: ${dir}）`

    const preview = refs.map(r => {
      const head = `  ${r.rel} · ${r.count} 处`
      // 行号示例最多 3 行，避免大文件刷屏；超出给「…」提示
      const samples = (r.lines || []).map(l => `    L${l.line}: ${l.text}`)
      return samples.length ? [head, ...samples].join('\n') : head
    }).join('\n')
    if (input.dry_run) {
      return `SafeRename 预览（${refs.length} 个文件，${refs.reduce((a, r) => a + r.count, 0)} 处引用）:\n${preview}\n\n确认后去掉 dry_run 执行`
    }

    // 执行替换
    const changed = []
    for (const r of refs) {
      const oldContent = readFileSync(r.file, 'utf-8')
      const newContent = oldContent.split(from).join(to)
      backupBeforeOverwrite(r.file, newContent, input.backup_note || '')
      if (this.undoStore) this.undoStore.saveSnapshot(r.file, oldContent, input.backup_note || '', newContent)
      atomicWrite(r.file, newContent)
      changed.push(r.rel)
    }
    return `SafeRename 完成：${from} → ${to}\n${changed.map(c => `  ✓ ${c}`).join('\n')}`
  }
}

// ─── 7. Sleep：主动等待 ────────────────────────────────────
// 为什么需要专门的工具而不是 `Bash sleep 5`：
//   1. Bash 是风险最高的工具，为了等几秒去开一个 shell 不合理
//   2. `Bash sleep` 期间 Ctrl+C 只能杀子进程，工具本身仍在等待返回
//   3. Bash 有 600s 超时上限且输出会进结果，纯等待场景全是噪音
// 典型用途：等构建产物落盘、等服务端口就绪、等异步任务、给上游限流留冷却间隔。
export class SleepTool extends Tool {
  constructor() {
    super({
      name: 'Sleep',
      description: '暂停执行指定秒数后继续。用于等构建完成、等服务启动、等异步任务、'
        + '给限流留冷却间隔。\n'
        + '【别用它做轮询】要等子 Agent 用 AgentOutput({block:true})，'
        + '要等界面用 phone_wait，要等后台命令用 BashOutput —— 那些会在条件满足时'
        + '立刻返回，比盲等固定秒数快得多。\n'
        + '【上限 300 秒】需要更久说明该换成后台任务 + 事件回调。',
      input_schema: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: '等待秒数，0.1 到 300' },
          reason: { type: 'string', description: '可选：为什么要等（写进结果，方便回溯）' },
        },
        required: ['seconds'],
      },
      // 纯等待，不碰文件系统也不改状态
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      validateInput: (input) => {
        const s = Number(input?.seconds)
        if (!Number.isFinite(s)) return 'seconds 必须是数字'
        if (s < 0.1) return 'seconds 不能小于 0.1'
        if (s > 300) return 'seconds 不能超过 300（更久请改用后台任务）'
        return null
      },
    })
  }

  async execute(input, ctx = {}) {
    const seconds = Number(input.seconds)
    const ms = Math.round(seconds * 1000)
    const startedAt = Date.now()
    // 【必须响应 ctx.signal】否则 Ctrl+C 之后这个工具还在挂着，
    // 用户按了中断却要等它睡完 —— 这正是不用 `Bash sleep` 的理由之一。
    const interrupted = await new Promise((resolve) => {
      let timer = null
      let ticker = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (ticker) clearInterval(ticker)
      }
      const onAbort = () => { cleanup(); resolve(true) }
      // 【倒计时要在等待期间可见 · 2026-09-04】
      // 只在结束后的结果行写「已等待 100s」是没用的：那时候等待早结束了，
      // 而「还要等多久」恰恰是等待期间才需要的信息（原来那几秒屏幕上只有 spinner，
      // 看不出是在等待还是卡死）。用 ctx.onProgress 每秒推一次剩余时间。
      // 只有 ≥3 秒才开 ticker：短等待推进度纯闪屏。
      //
      // ⚠ 必须带 { replace: true }（2026-09-06 修）：
      //   onProgress 默认是**追加**语义（Bash 的输出本来就要一行行累积），
      //   而倒计时每秒推的是「同一行的新版本」，走追加就变成
      //     剩 88/100s
      //     剩 87/100s
      //     剩 86/100s   ← 一直往下堆，屏幕被刷满
      //   replace 让 UI 侧把这次内容**整体替换**掉上次的，实现原地刷新。
      if (typeof ctx.onProgress === 'function' && seconds >= 3) {
        // 文案用分数「剩 3/4」：分子=剩余秒、分母=总秒数，一眼看出还要等多久。
        // 用 ceil 避免结束前显示「剩 0」。
        ticker = setInterval(() => {
          const left = Math.ceil(Math.max(0, seconds - (Date.now() - startedAt) / 1000))
          try { ctx.onProgress(`剩 ${left}/${seconds}s`, { replace: true }) } catch {}
        }, 1000)
        if (ticker.unref) ticker.unref()
      }
      timer = setTimeout(() => {
        cleanup()
        if (ctx.signal) ctx.signal.removeEventListener?.('abort', onAbort)
        resolve(false)
      }, ms)
      if (ctx.signal) {
        if (ctx.signal.aborted) { onAbort(); return }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    const actual = ((Date.now() - startedAt) / 1000).toFixed(1)
    const why = input.reason ? `（${String(input.reason).slice(0, 80)}）` : ''
    // 结果行保持简洁：等待过程中的进度由上面的 onProgress 倒计时负责，
    // 这里再写一遍目标值属于事后重复（等待已经结束，那个数字没有决策价值）。
    // 只有「被中断」值得说清还差多少 —— 那说明目标没达成。
    if (interrupted) return `等待被中断：实际 ${actual}s / 目标 ${seconds}s${why}`
    return `已等待 ${actual}s${why}`
  }
}
