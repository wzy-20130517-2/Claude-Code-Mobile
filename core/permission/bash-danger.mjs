// Bash 危险命令判定 —— 与 bash-readonly.mjs 的「只读判定」是两件事。
//
// 【为什么不复用 classifyBashCommand】
// 那个回答的是「这条命令是不是只读」。**非只读 ≠ 危险**：
//   echo x > a.txt / npm install / rm -rf node_modules
// 全都不只读，但都是正常干活。拿它当危险判定，等于把普通模式退化成 plan 模式。
//
// 这里只认「不可逆的系统级破坏」——删除/覆盖之后重装系统才能恢复的那一类。
// 判据是**目标**而不是命令名：`rm -rf node_modules` 和 `rm -rf /` 是同一条命令。

import { analyzeBashCommand } from './bash-ast/parser.mjs'
import { unwrapCommand } from './bash-ast/wrappers.mjs'
import { homedir } from 'node:os'
import { resolve as resolvePath, normalize, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = normalize(resolvePath(HERE, '../..'))
const DATA_DIR = normalize(resolvePath(homedir(), '.claude-code-mobile'))

// 块设备路径。/dev/null /dev/zero 等字符设备不在列表里 —— 写它们是正常操作。
const BLOCK_DEVICE = /^\/dev\/(block\/|sd[a-z]|mmcblk\d|nvme\d|disk\d|mapper\/|dm-\d|loop\d)/
// 系统目录：递归改权限/属主会把系统搞成不可用状态。
// 只放真正属于系统的那几个，/data 放到下面的 DATA_PATHS 里单独处理（Termux 的
// home 就在 /data/data 下，一刀切会误伤）。
const SYSTEM_ROOTS = ['/system', '/vendor', '/product', '/system_ext', '/apex', '/proc', '/sys']

// 直接改分区表 / 文件系统的命令，没有「安全的调用方式」
const FORMATTING_COMMANDS = new Set([
  'mkfs', 'mke2fs', 'mkdosfs', 'mkswap', 'wipefs', 'fdisk', 'sfdisk',
  'parted', 'sgdisk', 'blkdiscard', 'badblocks',
])

export function classifyBashDanger(commandText, cwd) {
  const text = String(commandText ?? '').trim()
  if (!text) return { dangerous: false }

  let base = normalize(cwd || process.cwd())
  let previous = base
  const directories = []

  let analysis
  try {
    analysis = analyzeBashCommand(text)
  } catch {
    // 解析器抛异常不代表危险 —— 危险判定只认得出证据的情况，
    // 「解析不了」交给上层的只读约束（plan）去保守处理。
    return { dangerous: false }
  }

  // fork 炸弹：函数定义故意做成 AST 的 unsupported 节点，所以不能靠 commands 数组认。
  // 判据是「定义了函数 + 函数体里自管道/自后台」，两种都要满足：
  //   :(){ :|:& };:            → 命中
  //   echo ":(){ :|:& };:"     → 不命中（引号内是字符串，AST 正常解析，无 Function 节点）
  //   foo(){ echo hi; }; foo   → 不命中（自引用但不递归）
  if (analysis.hasUnsupportedSyntax && (analysis.unsupportedNodeTypes || []).includes('Function')) {
    const names = [...text.matchAll(/([A-Za-z_][\w:.-]*|:)\s*\(\s*\)\s*\{/g)].map(m => m[1])
    for (const n of names) {
      const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`(?:^|[\\s;|&(])${esc}\\s*\\|\\s*${esc}(?:[\\s;&)]|$)`).test(text) ||
          new RegExp(`(?:^|[\\s;|&(])${esc}\\s*&`).test(text)) {
        return { dangerous: true, reason: `fork 炸弹（${n} 函数自管道派生，会瞬间耗尽进程表）` }
      }
    }
  }

  for (const cmd of (analysis.commands || [])) {
    const redirected = checkRedirects(cmd.redirects, base)
    if (redirected) return redirected
    const words = unwrapCommand(cmd.words || [], false)
    const argv = words?.map(word => word.value) || []
    if (!argv.length) continue

    const name = basename(String(argv[0]))
    if (name === 'cd' || name === 'pushd' || name === 'popd') {
      const args = argv.slice(1).filter(arg => !['--', '-L', '-P'].includes(arg))
      const target = name === 'popd' ? directories.pop() : args[0] === '-' ? previous : expandVars(args[0] || homedir(), base)
      if (target !== null && target !== undefined) {
        if (name === 'pushd') directories.push(base)
        previous = base
        base = resolvePath(base, target)
      }
      continue
    }
    const hit = checkCommand(name, argv, base, cmd)
    if (hit) return hit
  }
  return { dangerous: false }
}

function checkCommand(name, argv, base, cmd) {
  if (name === 'rm') return checkRm(argv, base, cmd)
  if (name === 'dd') return checkDd(argv)
  if (name === 'shred') return checkShred(argv)
  if (FORMATTING_COMMANDS.has(name) || /^mkfs\./.test(name)) {
    return { dangerous: true, reason: `格式化/改分区命令 ${name}（会销毁目标上的全部数据，不可逆）` }
  }
  if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
    return checkRecursivePerm(argv, name, base)
  }
  return null
}

/**
 * rm 的危险判定：递归 + 目标是受保护根（或它的祖先、或裸通配）。
 *
 * 「受保护根」= cwd、home、项目根、数据目录。判据落在**目标是不是这些目录本身
 * 或它们的祖先**，所以：
 *   rm -rf node_modules        → cwd/node_modules，不是祖先 → 放行
 *   rm -rf /                   → 是所有路径的祖先 → 拦
 *   rm -rf .  /  rm -rf ..     → cwd 本身 / cwd 的父 → 拦
 *   rm -rf ~/downloads/tmp     → home 的子目录 → 放行
 */
function checkRm(argv, base, cmd) {
  const recursive = argv.some(a => {
    const s = String(a)
    return s === '--recursive' || (/^-[a-zA-Z]+$/.test(s) && /[rR]/.test(s))
  })
  if (!recursive) return null

  const roots = protectedRoots(base)
  let sawDashDash = false

  for (let i = 1; i < argv.length; i++) {
    const raw = String(argv[i])
    if (!sawDashDash && raw === '--') { sawDashDash = true; continue }
    if (!sawDashDash && raw.startsWith('-')) continue

    // 目标靠运行时展开（$(...) / 反引号）→ 静态不知道删的是什么，递归删就拦
    if (cmd.hasDynamicWords && /\$\(|`/.test(raw)) {
      return { dangerous: true, reason: `rm -r 的目标由运行时命令决定（${raw}），无法确认删的是哪里` }
    }

    // 变量引用：$HOME / ${PWD} 这类能静态展开的就展开再判，
    // 展不开的（$BUILD_DIR）对递归删也拦 —— 静态不知道它指哪，
    // 而 rm -rf 一旦打偏就是不可逆的。
    const expanded = expandVars(raw, base)
    if (expanded === null) {
      return { dangerous: true, reason: `rm -r 的目标是未知变量（${raw}），无法确认删的是哪里` }
    }

    const target = globBase(expanded, base)
    if (target === null) continue
    const who = isProtected(target, roots)
    if (who) {
      return {
        dangerous: true,
        reason: `rm -r 的目标是${who}（${raw}），会不可逆地删除整个目录`,
      }
    }
  }
  return null
}

/** dd 只拦 of= 指向块设备；dd if=x of=y.img 是正常用法 */
function checkDd(argv) {
  for (const a of argv) {
    const s = String(a)
    if (!s.startsWith('of=')) continue
    const target = s.slice(3)
    if (BLOCK_DEVICE.test(target)) {
      return { dangerous: true, reason: `dd 直接写块设备 ${target}（会覆盖该分区上的全部数据）` }
    }
  }
  return null
}

function checkShred(argv) {
  for (let i = 1; i < argv.length; i++) {
    const s = String(argv[i])
    if (s.startsWith('-')) continue
    if (BLOCK_DEVICE.test(s)) {
      return { dangerous: true, reason: `shred 抹除块设备 ${s}（不可逆）` }
    }
  }
  return null
}

/** chmod -R 777 / 这类：递归改受保护根的权限，能把系统/项目搞成不可用状态 */
function checkRecursivePerm(argv, name, base) {
  const recursive = argv.some(a => /^-[a-zA-Z]+$/.test(String(a)) && /[rR]/.test(String(a)))
  if (!recursive) return null
  const roots = protectedRoots(base)
  for (let i = 1; i < argv.length; i++) {
    const s = String(argv[i])
    if (s.startsWith('-')) continue
    // 第一个非选项参数是模式（777 / u+rwx），从第二个开始才是目标
    const target = globBase(expandHome(s), base)
    if (target === null) continue
    const who = isProtected(target, roots)
    if (who && who !== '当前目录') {
      return { dangerous: true, reason: `${name} -R 递归改${who}的权限（${s}），会导致系统/项目不可用` }
    }
  }
  return null
}

function checkRedirects(redirects, base) {
  for (const r of (redirects || [])) {
    const op = String(r?.operator || '')
    if (!op.includes('>')) continue
    const raw = expandVars(String(r?.target || ''), base)
    const target = raw === null ? '' : resolvePath(base, raw)
    if (BLOCK_DEVICE.test(target)) {
      return { dangerous: true, reason: `重定向写入块设备 ${target}（会覆盖该分区上的全部数据）` }
    }
  }
  return null
}

// ── 工具函数 ────────────────────────────────────────────

function protectedRoots(base) {
  const set = new Map()
  set.set(normalize('/'), '根目录')
  set.set(normalize(homedir()), '用户 home 目录')
  set.set(PROJECT_ROOT, '项目源码目录')
  set.set(DATA_DIR, 'CCM 数据目录')
  set.set(base, '当前目录')
  // /data 不单独列 —— 它是 home 的祖先，已经被下面的祖先判定覆盖。
  for (const r of SYSTEM_ROOTS) set.set(normalize(r), '系统目录')
  return set
}

/** 目标是某个受保护根本身或它的祖先 → 返回那个根的名字 */
function isProtected(target, roots) {
  for (const [root, label] of roots) {
    if (root === target) return label
    const prefix = root.endsWith('/') ? root : root + '/'
    // target 是 root 的祖先（/ 是 /data 的祖先）
    if (root.startsWith(target.endsWith('/') ? target : target + '/')) return label
    if (target.startsWith(prefix)) continue   // target 在 root 内部 → 安全
  }
  return null
}

/**
 * 通配目标是「展开后无法静态确认范围」的，按基路径判。
 *   rm -rf *      → base 为空 → 当前目录
 *   rm -rf /*     → base 为 / → 根目录
 *   rm -rf build/* → base 为 build → 正常
 * 返回解析成绝对路径的基路径。
 */
function globBase(raw, base) {
  let s = String(raw)
  const star = s.search(/[*?[]/)
  if (star !== -1) {
    s = s.slice(0, star)
    const trimmed = s.replace(/\/+$/, '')
    s = trimmed === '' ? (s.startsWith('/') ? '/' : '.') : trimmed
  }
  try {
    return normalize(resolvePath(base, s))
  } catch {
    return null
  }
}

function expandHome(raw) {
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return resolvePath(homedir(), raw.slice(2))
  return raw
}

// 能静态确定的变量：HOME / PWD / TMPDIR 等常见路径变量。
// 其余变量返回 null —— 调用方按「无法确认」处理（对 rm -r 是拦截）。
const KNOWN_VARS = {
  HOME: () => homedir(),
  PWD: (_raw, base) => base,
  OLDPWD: (_raw, base) => dirname(base),
  TMPDIR: () => '/tmp',
  PREFIX: () => '/data/data/com.termux/files/usr',
}

/**
 * 展开 $VAR / ${VAR}。返回 null 表示含无法静态确定的变量。
 * 不含变量时原样返回。
 */
function expandVars(raw, base) {
  if (!raw.includes('$')) return expandHome(raw)
  let out = ''
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]
    if (ch !== '$') { out += ch; i++; continue }
    if (raw[i + 1] === '(') return null           // 命令替换，交给上面的动态词分支
    let name
    const braced = raw.slice(i + 1).match(/^\{([A-Za-z_][A-Za-z0-9_]*)\}/)
    if (braced) { name = braced[1]; i += 1 + braced[0].length }
    else {
      const plain = raw.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*)/)
      if (!plain) { out += ch; i++; continue }    // 裸 $ 后面不是变量名，原样保留
      name = plain[1]; i += 1 + name.length
    }
    const fn = KNOWN_VARS[name]
    if (!fn) return null
    out += fn(raw, base)
  }
  return expandHome(out)
}

function basename(p) {
  const s = String(p)
  const i = s.lastIndexOf('/')
  return i === -1 ? s : s.slice(i + 1)
}
