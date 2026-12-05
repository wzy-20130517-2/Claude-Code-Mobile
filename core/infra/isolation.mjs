// 会话隔离围栏 —— 对齐官方 Claude Code 的 worktree isolation 执行层
//
// 【它解决什么问题】
// 切换 cwd（EnterWorktree / 子 agent isolation）只是改了**默认值**：
// 模型仍然可以 `Edit({file_path:"/主仓库/foo.js"})` 或者
// `Bash("cd /主仓库 && git checkout .")` 直接捅到隔离区外面。
// 官方在工具执行层做了强制校验，本模块是它的对应物。
//
// 【判定顺序】（对齐官方 num137.js:146366 fn80552 / 51862 fn32892）
//   1. cwd 必须落在隔离树内 —— 落在共享 checkout 或别的 worktree 都拒
//   2. 命令里显式的目录跳转（cd / pushd / git -C / env -C）必须指向树内
//   3. 重定向目标（> file）必须落在树内
//   4. 解析不了的一律拒绝（动态词、解析错误、语法超纲）
//      —— 这跟官方一致：**说不清就拒**，而不是赌它没问题。
//
// 【为什么不只查字符串前缀】
// `/repo/.claude/worktrees/a/../../secret` 前缀看着在树内，实际在外面；
// 符号链接同理。所以所有路径都先 resolve（尽量 realpath）再比较。
//
// 【与 Permission 的关系】这一层**在权限之上**，且不可被 permissions.json 放行：
// 它是隔离语义的一部分，能放行就不叫隔离了。

import { resolve, relative, isAbsolute, dirname, basename } from 'node:path'
import { realpathSync, existsSync } from 'node:fs'
import { analyzeBashCommand } from '../permission/bash-ast/parser.mjs'
import { unwrapCommand } from '../permission/bash-ast/wrappers.mjs'

/** 写类工具 → 从 input 里取目标路径的字段名（按优先级）。 */
const WRITE_TARGET_KEYS = {
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  HashlineEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
  ApplyPatch: ['base_path'],   // patch 内路径都相对它
  Read: [],                    // 读不受限（官方也是只管写）
}

/**
 * 尽量拿到真实路径。文件还不存在时（新建）退回 resolve 父目录 + 文件名 ——
 * 直接 realpath 会抛 ENOENT，那会让「新建一个合法文件」被误判成失败。
 */
function realish(p) {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    try {
      const dir = realpathSync(dirname(abs))
      return resolve(dir, basename(abs))
    } catch {
      return abs
    }
  }
}

/** p 是否在 root 内（含 root 本身）。两者都先取真实路径。 */
export function isInside(root, p) {
  if (!root || !p) return false
  const r = realish(root)
  const t = realish(p)
  if (r === t) return true
  const rel = relative(r, t)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 这个目标是不是「共享 checkout 里、且不在本 worktree 内」的路径。
 *
 * 【为什么必须排除 root 本身】worktree 建在 `<repo>/.claude/worktrees/<name>`，
 * 天然是 parent 的子目录。只写 isInside(parent, x) 会把树内路径也判成违规 ——
 * 实测踩到：`cd core`（相对 worktree）被误拒，理由是「在共享 checkout 里」。
 *
 * 所以判据是两条同时成立：落在 parent 下 **且** 不在 root 下。
 */
function isProtectedCheckout(target, scope) {
  if (!scope.parent) return false
  return isInside(scope.parent, target) && !isInside(scope.root, target)
}

/**
 * 会话隔离状态。null = 没隔离，任何写都放行。
 *
 * @typedef {object} IsolationScope
 * @property {string} root       隔离树根（worktree 路径）
 * @property {string} [parent]   父会话 cwd / 主 checkout，用于错误提示
 * @property {string} [label]    展示名（"本会话" / "子 Agent worker-1"）
 */

/**
 * 校验一次工具调用是否被允许。
 *
 * @param {object} opts
 * @param {string} opts.toolName
 * @param {object} opts.input
 * @param {string} opts.cwd       当前工具执行 cwd
 * @param {IsolationScope|null} opts.scope
 * @returns {{ok:true} | {ok:false, message:string}}
 */
export function checkIsolation({ toolName, input = {}, cwd, scope }) {
  if (!scope || !scope.root) return { ok: true }
  const root = scope.root
  const label = scope.label || '本会话'

  // ── 1. cwd 不能在「受保护的共享 checkout」里 ────────────────
  //
  // 【判据照官方 fn32892（num137.js:51862）】官方不是「不在 worktree 内就拒」，
  // 而是先算出「受保护根集合」（主 checkout + 原 cwd + linked worktree），
  // 只有当 cwd 落在其中**且不等于 worktree 自己**时才算逃逸。
  //
  // 差别是实打实的：cwd 在 /tmp 这种完全无关的地方时，官方**放行**
  // （escaped:false），因为它压根不碰受保护的东西。我一开始写成
  // 「不在树内就拒」，会把 `cd /tmp && ls` 这种完全无害的命令也拦掉 ——
  // 那是误杀，不是对齐。
  if (cwd && isProtectedCheckout(cwd, scope)) {
    return {
      ok: false,
      message: `${label}被隔离在 worktree ${root}，但它当前的工作目录是 ${cwd}（在共享 checkout 里）。\n`
        + `拒绝执行 —— 隔离会话的命令必须在自己的 worktree 里跑，不能退回主工作区。\n`
        + `请切回 ${root} 再执行。`,
    }
  }

  const keys = WRITE_TARGET_KEYS[toolName]
  if (keys && keys.length > 0) {
    for (const key of keys) {
      const v = input[key]
      if (typeof v !== 'string' || !v.trim()) continue
      // 相对路径按当前 cwd 解析 —— cwd 已确认不在共享 checkout 里，
      // 所以相对路径只可能落在 cwd 或它的子树，安全。
      const target = isAbsolute(v) ? v : resolve(cwd || root, v)
      // 【判据】只有**共享 checkout**是禁区。
      // 写 /tmp、写家目录、写别的项目的目录都不拦 —— 隔离保护的是
      // 「别人的工作区不被覆盖」，不是「什么都别碰」。
      // 这条与官方一致：官方管的是 git 层面的写入目标，不是全盘沙箱。
      if (isProtectedCheckout(target, scope)) {
        return {
          ok: false,
          message: `${label}被隔离在 worktree ${root}，但这次${toolName}要写 ${target}（在共享 checkout 里）。\n`
            + `拒绝执行 —— 不能改主工作区里的文件，那会把别人正在做的事覆盖掉。\n`
            + `改 ${root} 下的对应文件，或先退出 worktree 再改。`,
        }
      }
    }
    return { ok: true }
  }

  if (toolName === 'Bash' || (toolName === 'Monitor' && input.command)) {
    return checkBashIsolation(String(input.command || ''), cwd || root, scope, label)
  }

  return { ok: true }
}

/**
 * Bash 命令的隔离校验。
 *
 * 【判定口径】照官方 fn80552：**能证明在树内的才放行**。
 * 解析不了（语法错误 / 动态词 / 背景作业 / 超纲节点）就拒绝，
 * 因为「说不清它会不会跑出去」和「它会跑出去」在处理上等价。
 */
// ── 常量表（对齐官方 num137.js / regex9.js 的定义）──────────────

/** 会改变 git 写入目标的环境变量（官方 §2.2 前缀赋值那条）。 */
const GIT_TARGET_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_INDEX_FILE', 'GIT_SHALLOW_FILE',
  // 裸赋值场景官方还要多拦这些（D1）：它们能让 git 读到别的配置
  'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT', 'GIT_ALLOW_PROTOCOL',
  // 改变「相对路径基于哪」的变量
  'HOME', 'CDPATH', 'XDG_CONFIG_HOME',
])

/** git 的危险 config key（官方 fn80692，146774）。 */
const DANGEROUS_GIT_CONFIG = [
  /^core\.worktree$/i,
  /^core\.bare$/i,
  /^include\./i,
  /^includeif\./i,
  /^protocol\.(\w+\.)?allow$/i,
  /^core\.(sshcommand|gitproxy)$/i,
]

/** 以字符串为代码执行的命令（官方 set2302 = set284 - {exec, nocorrect}）。 */
const STRING_EXEC_COMMANDS = new Set([
  'eval', 'source', '.', 'fc', 'coproc', 'trap', 'enable',
  'mapfile', 'readarray', 'hash', 'bind', 'complete', 'compgen', 'alias', 'let',
])

/** 把 git 的参数/目录交给运行时决定的命令。 */
const ARG_FEEDING_COMMANDS = new Set(['xargs', 'parallel'])
/** find 的「每个匹配都切一次目录」选项。 */
const FIND_CHDIR_FLAGS = new Set(['-execdir', '-okdir'])

/** 命令名解析成 basename（`/usr/bin/git` → `git`）。 */
function cmdBasename(w) {
  const s = String(w || '')
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return (i === -1 ? s : s.slice(i + 1)).toLowerCase()
}

/** 这个 argv 里 git 的位置；没有返回 -1。 */
function gitIndexOf(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (cmdBasename(argv[i]) === 'git') return i
  }
  return -1
}

/**
 * 路径可验证性收口（对齐官方 fn80702，146777）。
 * 返回解析后的绝对路径；返回 null = 无法静态验证 ⇒ 调用方应拒绝。
 */
function verifiablePath(raw, base, hasUnquotedGlob = false) {
  const p = String(raw ?? '')
  if (!p) return null
  // 运行时才确定的占位符（本解析器用 dynamic 标记，这里兜底）
  if (p.includes('__CMDSUB_OUTPUT__') || p.includes('__TRACKED_VAR__')) return null
  if (p.includes('{}') || p.includes('\x00')) return null
  // 伪文件系统 / 网络形 / 路径穿越 / 家目录简写 —— 官方一律视为不可验证
  if (/(^|[\\/])proc[\\/](self|thread-self|\d+)([\\/]|$)/i.test(p)) return null
  if (/(^|[\\/])dev[\\/](fd|stdin|stdout|stderr)([\\/]|$)/i.test(p)) return null
  if (/^[\\/]System[\\/]Volumes[\\/]/.test(p)) return null
  if (/^[\\/]Volumes[\\/]/.test(p)) return null
  if (/(^|[\\/])proc[\\/]cygdrive([\\/]|$)/.test(p)) return null
  if (/^[\\/]\.\.[\\/]/.test(p)) return null
  if (p.includes('~')) return null
  if (p === '.' || p === '..') return null
  if (hasUnquotedGlob && /[*?[]/.test(p)) return null
  const resolved = isAbsolute(p) ? resolve(p) : resolve(base, p)
  if (/[*?[]/.test(resolved) && hasUnquotedGlob) return null
  return resolved
}

/**
 * 解析 git 自己的选项，找出它会写到哪里（对齐官方 fn80682，146699）。
 *
 * @returns {{chdirs:string[], pins:Array<{flag:string,value:string}>, bare:boolean,
 *            opaque:string|null, configKeys:string[]}}
 */
function parseGitArgs(argv, gitIdx, baseDir) {
  const out = { chdirs: [], pins: [], bare: false, opaque: null, configKeys: [] }
  // 从 git 之后开始扫，遇到第一个非选项词（子命令）就停
  for (let i = gitIdx + 1; i < argv.length; i++) {
    const a = String(argv[i])
    if (a === '--') break
    if (a === '-C') {
      const v = argv[i + 1]
      if (v !== undefined) { out.chdirs.push(v); i += 1 }
      continue
    }
    if (a === '--bare') { out.bare = true; continue }
    // --git-dir / --work-tree，支持 `--flag value` 和 `--flag=value`
    for (const flag of ['--git-dir', '--work-tree']) {
      if (a === flag) {
        const v = argv[i + 1]
        if (v === undefined) return out   // 无值：官方直接 break
        out.pins.push({ flag, value: v })
        i += 1
      } else if (a.startsWith(flag + '=')) {
        out.pins.push({ flag, value: a.slice(flag.length + 1) })
      }
    }
    // -c key=value / --config-env[=]key
    if (a === '-c' || a === '--config-env' || a.startsWith('--config-env=')) {
      const inline = a.startsWith('--config-env=')
      const raw = inline ? a.slice(13) : String(argv[i + 1] ?? '')
      if (!inline) i += 1
      const key = raw.split('=')[0].toLowerCase()
      out.configKeys.push(key)
      // 危险 key（core.worktree / core.bare / include.* …）能改 git 的写入位置
      for (const re of DANGEROUS_GIT_CONFIG) {
        if (re.test(key)) { out.opaque = `${a} ${key}`; return out }
      }
      continue
    }
    // 这几个的值也参与「运行时确定」判定
    if (a === '--namespace' || a === '--attr-source' || a === '--shallow-file') {
      const v = argv[i + 1]
      if (v !== undefined) { out.pins.push({ flag: a, value: v }); i += 1 }
      continue
    }
    if (a.startsWith('-')) continue   // 其他选项：跳过（官方同样简化处理）
    break                              // 子命令，后面是操作数
  }
  return out
}

/**
 * Bash 命令的隔离校验（对齐官方 fn80552 num137.js:146366）。
 *
 * 【判定口径】只关心一件事：**这条命令会不会写到共享 checkout**。
 * 两条主线索：
 *   1. 目录层面 —— cwd / cd / -C / env -C / 重定向
 *   2. git 层面 —— 用 GIT_* 环境变量、--git-dir/--work-tree/--bare、
 *      危险 config key 把 git 的写入目标挪出 worktree
 *
 * 解析不了的（动态词、语法超纲、运行时喂参）一律拒绝 ——
 * 「说不清」和「会跑出去」在处理上等价。
 */
function checkBashIsolation(command, cwd, scope, label) {
  const root = scope.root
  if (!command.trim()) return { ok: true }

  const analysis = analyzeBashCommand(command)

  // ── 前置：解析成功且无动态成分 ────────────────────────────
  if (analysis.hasParseErrors || analysis.hasUnsupportedSyntax || analysis.hasDynamicWords) {
    const why = analysis.hasParseErrors ? '语法解析失败'
      : analysis.hasUnsupportedSyntax ? `含不支持的语法结构${analysis.unsupportedNodeTypes?.size ? `（${[...analysis.unsupportedNodeTypes].join('/')}）` : ''}`
      : '含 shell 运行时才确定的词（$VAR / $(...)）'
    return rejectBash(label, root, why)
  }

  const cmds = analysis.commands || []
  const root_ = root
  const cur = { dir: cwd }
  /** 本会话已导出的 GIT_* 变量（export / 前缀赋值的持久化追踪） */
  const exported = new Map()

  const reject = (why, hint = '') => rejectBash(label, root_, why, hint)

  for (let idx = 0; idx < cmds.length; idx++) {
    const cmd = cmds[idx]
    const words = unwrapCommand(cmd.words || [], false)
    if (!words) return reject('包含无法静态验证的包装命令选项')
    const argv = words.map(word => word.value)
    const name = cmdBasename(argv[0] || '')
    const prefix = (cmd.words || []).slice(0, (cmd.words || []).length - words.length)
    let commandDir = cur.dir || cwd
    for (const word of prefix) {
      const a = String(word.value)
      if (['-C', '-D', '-R', '--chdir', '--chroot'].includes(a) || /^--(?:chdir|chroot)=/.test(a)) {
        return reject('包装命令改变了工作目录或根目录，无法验证其内部命令的目标', '先用 cd 切到目标目录，再直接执行命令。')
      }
      const eq = a.indexOf('=')
      if (eq > 0 && GIT_TARGET_ENV.has(a.slice(0, eq))) {
        const dest = verifiablePath(a.slice(eq + 1), commandDir, cmd.hasUnquotedGlob)
        if (dest === null || isProtectedCheckout(dest, scope)) return reject(`包装命令中的 ${a.slice(0, eq)} 指向无法验证或受保护的路径`)
      }
    }
    for (const r of (cmd.redirects || [])) {
      if (!String(r.operator || '').includes('>')) continue
      const dest = verifiablePath(String(r.target || ''), commandDir, cmd.hasUnquotedGlob)
      if (dest === null || isProtectedCheckout(dest, scope)) return reject(`重定向目标「${r.target}」无法验证或位于共享 checkout`)
    }

    // ── A. 命令名前缀赋值（GIT_DIR=/x git ...）───────────────
    for (const ass of (cmd.envAssignments || [])) {
      const key = String(ass.name || '')
      if (!GIT_TARGET_ENV.has(key)) continue
      const v = verifiablePath(ass.value, cur.dir, cmd.hasUnquotedGlob)
      if (v === null) {
        return reject(`用 ${key} 指定了一个静态无法验证的目标（${ass.value}）`,
          `去掉 ${key}，直接在被隔离的 worktree 里操作。`)
      }
      if (isProtectedCheckout(v, scope)) {
        return reject(`用 ${key} 把 git 指到了共享 checkout（${v}）`,
          `去掉 ${key}，让 git 用当前 worktree。`)
      }
      exported.set(key, v)
    }

    // ── B. export GIT_DIR=/x（持久化到后续命令）──────────────
    if (name === 'export' || name === 'declare' || name === 'typeset' || name === 'local') {
      for (let i = 1; i < argv.length; i++) {
        const a = String(argv[i])
        const eq = a.indexOf('=')
        if (eq === -1) continue
        const key = a.slice(0, eq)
        if (!GIT_TARGET_ENV.has(key)) continue
        const v = verifiablePath(a.slice(eq + 1), cur.dir, cmd.hasUnquotedGlob)
        if (v === null) return reject(`导出了静态无法验证的 ${key}（${a.slice(eq + 1)}）`)
        if (isProtectedCheckout(v, scope)) return reject(`导出的 ${key} 指向共享 checkout（${v}）`)
        exported.set(key, v)
      }
      continue
    }

    // ── C. 目录跳转：cd / pushd / popd / chdir ────────────────
    if (name === 'cd' || name === 'pushd' || name === 'popd' || name === 'chdir') {
      if (name === 'popd') { cur.dir = cwd; continue }
      const target = argv[1]
      if (target === undefined) { cur.dir = null; continue }   // 回家目录：基准变未知
      const dest = verifiablePath(target, cur.dir || cwd, cmd.hasUnquotedGlob)
      if (dest === null) {
        return reject(`cd 的目标「${target}」静态无法验证`)
      }
      if (isProtectedCheckout(dest, scope)) {
        return reject(`cd 到 ${dest}（在共享 checkout 里）`,
          `改在 ${root_} 下做，或先退出 worktree。`)
      }
      cur.dir = dest
      continue
    }

    // ── D. env：-C/--chdir + 环境变量 ────────────────────────
    if (name === 'env') {
      const chdirs = []
      for (let i = 1; i < argv.length; i++) {
        const a = String(argv[i])
        if (a === '-C' || a === '--chdir') {
          if (argv[i + 1] !== undefined) { chdirs.push(argv[i + 1]); i += 1 }
          continue
        }
        if (a.startsWith('--chdir=')) { chdirs.push(a.slice(8)); continue }
        // env NAME=value
        const eq = a.indexOf('=')
        if (eq > 0 && !a.startsWith('-')) {
          const key = a.slice(0, eq)
          if (GIT_TARGET_ENV.has(key)) {
            const v = verifiablePath(a.slice(eq + 1), cur.dir || cwd, cmd.hasUnquotedGlob)
            if (v === null) return reject(`env 里设置了一个静态无法验证的 ${key}`)
            if (isProtectedCheckout(v, scope)) return reject(`env 里的 ${key} 指向共享 checkout（${v}）`)
            exported.set(key, v)
          }
        }
      }
      // 多个 -C：last-wins，官方明确拒绝（C9）
      if (chdirs.length > 1) {
        return reject(`给了 ${chdirs.length} 个 -C/--chdir（最后一个生效，无法验证到底在哪跑）`,
          '只留一个 -C，或者直接在被隔离的 worktree 里执行。')
      }
      if (chdirs.length === 1) {
        const dest = verifiablePath(chdirs[0], cur.dir || cwd, cmd.hasUnquotedGlob)
        if (dest === null) return reject(`env -C 的目标「${chdirs[0]}」静态无法验证`)
        if (isProtectedCheckout(dest, scope)) return reject(`env -C 指向 ${dest}（在共享 checkout 里）`)
        cur.dir = dest
      }
      continue
    }

    // ── E. git 本身 ─────────────────────────────────────────
    //
    // 【gitIndexOf 只看「命令名是不是 git」】所以 `xargs git status` 里
    // gitIndexOf 返回 -1（命令名是 xargs），但 git 这个词就在 argv 里 ——
    // 这种情况恰恰是最危险的：git 的参数由运行时填充。
    // 所以要分两个判据：
    //   gi  = 「本条命令名是 git」→ 检查 git 自己的选项
    //   hasGitWord = 「argv 里任何位置出现 git」→ 触发喂参/字符串执行检查
    const gi = gitIndexOf(argv)
    // 【易踩的坑】gitIndexOf 扫的是整个 argv，所以 `xargs git status` 会返回 1。
    // 但那时命令名是 xargs，git 的参数由运行时填充，绝不能当成「普通 git 命令」
    // 去 parseGitArgs —— 必须按「git 出现在非 git 命令里」处理。
    const nameIsGit = cmdBasename(name || argv[0] || '') === 'git'
    if (gi === -1 || !nameIsGit) {
      // ── 字符串当代码执行：无条件拒绝 ──
      //
      // 官方口径（§7.6 / C3）：set2302 里的命令（eval/source/./alias/trap …）
      // 只要带参数就拒。**不等解析出 git 字样** —— `eval "$X"` 里 X 是
      // 什么完全在运行时决定，静态看不到，赌不起。
      // `.` 的 basename 特判：只在位置 0 才算 source（避免把路径里的 . 误判）。
      const isDotSource = name === '.' && String(argv[0] ?? '') === '.'
      if ((STRING_EXEC_COMMANDS.has(name) || isDotSource) && argv.length > 1) {
        return reject(`用 ${name} 把字符串当代码执行，无法验证它会不会写到 worktree 外`,
          '把要执行的命令直接写出来，不要经过 eval/source/alias。')
      }
      const hasGitWord = argv.some(a => cmdBasename(a) === 'git')
      const gitLater = cmds.slice(idx + 1).some(c => gitIndexOf(c.argv || []) !== -1
        || (c.argv || []).some(a => cmdBasename(a) === 'git'))
      if (hasGitWord || gitLater) {
        if (ARG_FEEDING_COMMANDS.has(name)) {
          return reject(`用 ${name} 把参数在运行时喂给后面的 git，无法验证它作用于哪个仓库`,
            '把 git 命令单独写一条。')
        }
        if (name === 'find' && argv.some(a => FIND_CHDIR_FLAGS.has(String(a)))) {
          return reject('用 find -execdir/-okdir 会对每个匹配切一次目录再跑后面的 git，无法验证',
            '把 git 命令单独写一条。')
        }
      }
      // 普通命令：只再看重定向（见 F）
    } else if (nameIsGit) {
      // E1. 命令名本身是 glob（`g*t status`）—— bash 运行时才解析成 git
      if (cmd.hasUnquotedGlob && /[*?[]/.test(String(argv[gi]))) {
        return reject(`把命令名写成了 glob（${argv[gi]}），bash 要到运行时才解析成什么`,
          '把命令名写全。')
      }
      const g = parseGitArgs(argv, gi, commandDir)
      if (g.opaque) {
        return reject(`用 ${g.opaque} 注入 git 配置，会改变 git 写到哪里`,
          '去掉这个参数。')
      }
      // -C：等价于切目录
      for (const rawC of g.chdirs) {
        const dest = verifiablePath(rawC, commandDir, cmd.hasUnquotedGlob)
        if (dest === null) return reject(`git -C 的目标「${rawC}」静态无法验证`)
        if (isProtectedCheckout(dest, scope)) {
          return reject(`git -C 指向 ${dest}（在共享 checkout 里）`,
            `去掉 -C，直接在 ${root_} 下执行。`)
        }
        commandDir = dest
      }
      // --bare：裸仓库没有工作区，写的就是仓库本身
      if (g.bare) {
        return reject('--bare 操作的是裸仓库本身，会绕过 worktree 隔离',
          '去掉 --bare。')
      }
      // --git-dir / --work-tree
      for (const pin of g.pins) {
        const dest = verifiablePath(pin.value, commandDir, cmd.hasUnquotedGlob)
        if (dest === null) {
          return reject(`${pin.flag} 的值「${pin.value}」静态无法验证`,
            `去掉 ${pin.flag}。`)
        }
        if (isProtectedCheckout(dest, scope)) {
          return reject(`${pin.flag} 指向 ${dest}（在共享 checkout 里）`,
            `去掉 ${pin.flag}，让 git 用当前 worktree。`)
        }
      }
    }

  }

  return { ok: true }
}

/** 统一的拒绝措辞构造。 */
function rejectBash(label, root, why, hint = '') {
  return {
    ok: false,
    message: `${label}被隔离在 worktree ${root}，但这条命令${why.includes('无法') ? '' : ''}${why}。\n`
      + `拒绝执行 —— 隔离会话的命令不能写到共享 checkout 里。\n`
      + (hint || `改在 ${root} 下完成，或先退出 worktree。`),
  }
}
