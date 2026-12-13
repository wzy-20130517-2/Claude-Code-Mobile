// Claude Code Mobile - 持久化
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, openSync, readSync, closeSync, renameSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../infra/paths.mjs'

/**
 * 从 Markdown 文本里提取标题行（# / ## 级），**跳过代码块内部**。
 *
 * 【为什么需要】2026-10-04 实测：CLAUDE.md 里常有 ``` 围栏的 shell 片段，
 * 里面的注释（`# 1) 换 token`、`# 常用操作`）会被 `^#{1,2} ` 正则误判成标题——
 * 142k 文件里混进 7 条假标题，污染目录、还会让 Agent 去"取"不存在的章节。
 *
 * 【为什么不只认 ## 】CLAUDE.md 的一级标题 `# CLAUDE.md` 也是有效标题；
 * 但代码块里的 `#` 注释必须排除。判定方式：跟踪 ``` / ~~~ 围栏的开闭状态。
 * 缩进的围栏（列表里嵌的代码块）同样识别——先 trim 再判断。
 *
 * @param {string} text
 * @param {number} maxLevel 最多认到几级（默认 2 = # 和 ##）
 * @returns {string[]} 标题行原文（含前导 #）
 */
export function extractHeadingLines(text, maxLevel = 2) {
  const out = []
  let inFence = false
  let fenceChar = ''
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trimEnd()
    const t = line.trim()
    // 代码围栏开闭（``` 或 ~~~，至少 3 个）
    const fenceMatch = /^(`{3,}|~{3,})/.exec(t)
    if (fenceMatch) {
      const ch = fenceMatch[1][0]
      if (!inFence) { inFence = true; fenceChar = ch }
      else if (ch === fenceChar) { inFence = false; fenceChar = '' }
      continue
    }
    if (inFence) continue
    // 标题判定：^#{1,maxLevel} + 空格 + 内容
    const m = /^(#{1,6})\s+(.+)$/.exec(t)
    if (m && m[1].length <= maxLevel) out.push(t)
  }
  return out
}

export class ClaudeMdLoader {
  /**
   * 加载 CLAUDE.md（项目记忆）。
   *
   * 【搜索顺序 · 2026-10-03 用户要求】
   *   ① 用户数据目录的 CLAUDE.md（~/.claude-code-mobile/CLAUDE.md）—— **优先**
   *   ② 从 cwd 向上逐级找（原来的行为，支持多项目各自一份）
   *
   * 【为什么数据目录优先】用户原话：「CLAUDE.md，明晃晃的用户数据，被你完全忽略」。
   * 它 214KB 全是我和用户积累的项目记忆（踩过的坑、约定、教训），
   * 却被 git 跟踪着 —— 换台机器 clone 就丢，而且把版本库撑大。
   * 放数据目录后：跟着用户走、不进版本库、备份/清理时和别的用户数据一起处理。
   *
   * 【为什么还保留 cwd 向上搜索】CLAUDE.md 的原始语义是「项目级记忆」——
   * 用户可能在别的项目目录里也放一份（那个项目的约定）。
   * 数据目录那份是"全局记忆"，cwd 找到的是"本项目记忆"，两者都注入。
   */
  /**
   * 读一份 CLAUDE.md，超长时按「保留开头 + 后面列标题」压缩。
   *
   * 【2026-10-04 用户要求】原话：「md 会自动截断的，后面取 ## 标题行
   * 展示给 Agent 以便翻阅」。
   *
   * 【为什么不能只硬截断】原来是 `.slice(0, 35000)` —— 一刀切，后面全丢，
   * 而且是**静默的**：Agent 完全不知道文件里还有内容（用户 CLAUDE.md
   * 实测 142k 字符，只有 25% 进提示词，剩下 107k 无声消失）。
   * 超长时改成：
   *   ① 前 FULL_LIMIT 字符**完整保留**（最新的记录通常在后面……但标题
   *      能帮 Agent 知道有什么，需要时自己 Read 全文）
   *   ② 剩余部分只提取 `## ` 开头的标题行，拼成目录附在后面
   *   ③ 明确告诉 Agent「这是目录，要看正文用 Read 读原文件」
   * 这样 Agent 既知道文件里有什么，又能在需要时自己去翻，不再"不知道丢了什么"。
   *
   * 【为什么留的是开头而不是结尾】CLAUDE.md 的约定是"越靠后越新"，
   * 但开头放的是身份/规范类（工具铁律、思考语言要求），这些每轮都要用；
   * 后面的具体 bug 记录/教训是"查阅型"，标题目录足够指路。
   */
  static readWithToc(filePath, fullLimit = 35000) {
    const full = readFileSync(filePath, 'utf-8')
    if (full.length <= fullLimit) return { content: full, truncated: false, total: full.length }
    const head = full.slice(0, fullLimit)
    const tail = full.slice(fullLimit)
    // 提取尾部所有 ## 标题（# 一级标题少见，也收；### 太细不列）
    // 【排除代码块】2026-10-04：CLAUDE.md 里常有 ``` 围栏的 shell 片段，
    // 里面的注释（# 1) 换 token、# 常用操作 之类）会被 `^# ` 正则误认成标题——
    // 实测 142k 文件里混进 7 条假标题，污染目录、误导 Agent 去取不存在的"章节"。
    const titles = extractHeadingLines(tail)
    const toc = titles.length
      ? `\n\n---\n\n【以下内容因超长未完整注入，这里是标题目录（共 ${titles.length} 条）。` +
        `需要看某节正文时，用 Read 工具读原文件 ${filePath}】\n\n` + titles.join('\n')
      : `\n\n---\n\n【文件超长（${full.length} 字符），超出部分未注入且无标题可列】`
    return { content: head + toc, truncated: true, total: full.length, tocCount: titles.length }
  }

  static load(cwd, maxDepth = 5) {
    const contents = []
    // ① 用户数据目录的全局 CLAUDE.md（优先注入）
    try {
      const globalMd = join(DATA_DIR, 'CLAUDE.md')
      if (existsSync(globalMd)) {
        const r = ClaudeMdLoader.readWithToc(globalMd)
        contents.push({ path: globalMd, content: r.content, truncated: r.truncated, total: r.total })
      }
    } catch {}
    // ② 从 cwd 向上找（跳过与①相同的路径，避免重复注入）
    let dir = cwd
    for (let i = 0; i < maxDepth; i++) {
      const claudeMd = join(dir, 'CLAUDE.md')
      // 【上限 35000 字符】原来是 10000，导致 CLAUDE.md 只有 13% 被注入，
      // 而且是**静默截断**——用户偏好、最近的纠正记录全在截断线外读不到，
      // 于是同一个错反复犯（2026-08-30 实测发现）。
      // 35000 字符约 1.7 万 token，对 1M 上下文的模型可接受；精简后的 CLAUDE.md
      // （约 2 万字符）能完整进来。若以后再涨，优先精简文件而不是继续提上限。
      // 【2026-10-04】超长部分不再无声丢弃 —— 见 readWithToc 的标题目录机制。
      if (existsSync(claudeMd) && !contents.some(c => c.path === claudeMd)) {
        try {
          const r = ClaudeMdLoader.readWithToc(claudeMd)
          contents.push({ path: claudeMd, content: r.content, truncated: r.truncated, total: r.total })
        } catch {}
      }
      const parent = join(dir, '..'); if (parent === dir) break; dir = parent
    }
    return contents
  }
  static format(contents) { return contents.length === 0 ? '' : '\n\n# 项目上下文 (CLAUDE.md)\n\n' + contents.map(c => `## ${c.path}\n${c.content}\n`).join('\n') }
}

// 会话文件数上限（仿 trash.mjs 的 MAX_TRASH_FILES）：
// SessionStore.save 原来只写不删，会话文件无限累积（实测 10 个 1.2MB，
// 长期挂着会更胖）。超出上限时删 mtime 最旧的，但永不删当前正在写的那个。
const MAX_SESSION_FILES = 30

// ── 会话回收站（cleared/）────────────────────────────────────
//
// 【为什么不进 trash/】trash/ 是「文件修改/删除」的回收站（/trash、/undo），
// 里面该是源码、文档这类东西。会话是另一种东西：它是整段对话，
// 用 /clear-restore 恢复，混进 /trash 会让两个列表都变得没法看
//（实测：/trash 里 203 个文件里 84 个是同一份会话的重复副本）。
//
// 与 /clear-history 共用同一个目录和格式，所以 /clear-restore 能列出它们。
const CLEARED_DIR_NAME = 'cleared'
const MAX_CLEARED_FILES = 50

// ─────────────────────────────────────────────────────────────────────────
// 会话存储：JSONL 追加式
//
// 【为什么不是整文件重写（2026-11-06 改）】
// 旧实现是每个会话一个 .json，save() 时 JSON.stringify 整个历史再覆盖写。
// 两个真实后果：
//   1. **工具调用中途退出会丢数据**。旧实现只在「每轮结束」和「30 秒定时器」
//      两个时点落盘，而一次工具调用可能跑几分钟（Bash 长命令、子 Agent）。
//      这期间进程一挂，整轮的内容全没了 —— 用户抱怨的正是这个。
//   2. 重写成本随历史线性增长。会话到 600+ 条时，每轮都要序列化 ~1MB 再写盘。
//      所以「30 秒一次」不能再调小 —— 调小就是反复重写大文件。
//
// 官方 Claude Code 用 JSONL：每条 entry 一产生就入队，100ms 内追加一行
//（num137.js:13986 FLUSH_INTERVAL_MS = 100，14049 enqueueWrite，14185 drainQueuesOnce）。
// 追加是 O(1)，与历史长度无关，所以能做得又勤又便宜。
//
// 【格式】<sid>.jsonl
//   第 1 行：{ __meta: true, sessionId, title, savedAt, omitClaudeMd, tokenUsage, ... }
//   后续行 ：一条消息，原样一行 JSON
// 元数据放首行而不是每行重复：省空间，且 load 时读一行就知道标题/开关状态。
//
// 【兼容】旧 .json 在构造时自动迁移成 .jsonl，迁完原文件改名 .migrated
//（不删，万一迁移逻辑有 bug 还能找回；/trash 里也能看到）。
// ─────────────────────────────────────────────────────────────────────────

export function sessionContextMetadata(agent) {
  return {
    context: agent?.getLastPromptTokens?.() ?? 0,
    contextApprox: agent?.isApproxPromptTokens?.() === true,
  }
}

export function restoreSessionContext(agent, data) {
  const tokens = data.context ?? data.lastPromptTokens
  if (Number.isFinite(tokens) && tokens >= 0) {
    agent.setLastPromptTokens?.(tokens, data.contextApprox === true)
  }
  const usage = agent.getTokenUsage?.()
  if (usage) {
    for (const key of Object.keys(usage)) {
      const saved = data.tokenUsage?.[key]
      usage[key] = Number.isFinite(saved) && saved >= 0 ? saved : 0
    }
  }
}

/** 元数据字段：这些进首行，不进消息流。 */
const META_FIELDS = [
  'sessionId', 'title', 'savedAt', 'omitClaudeMd', 'todos',
  'tokenUsage', 'lastPromptTokens', 'context', 'contextApprox', 'createdAt', 'projectId',
  'branchedFrom', 'branchedAt', 'display',
  'providerId', 'model', 'thinking', 'thinkingEffort', 'research_mode',
  'workspacePath', 'updatedAt',
]

export class SessionStore {
  /**
   * @param {string} [rootDir] 数据根目录。**默认是家目录下的 ~/.claude-code-mobile**
   *   （经 core/paths.mjs 解析），不再用相对路径 ——
   *   原来默认 `'.claude-code-mobile'` 是相对 cwd 的，而 CLI 启动时 cwd 就是项目目录，
   *   于是 584MB 用户数据被写进源码仓库里（2026-10-03 用户要求彻底分离）。
   *   显式传参的调用方（web/server.mjs 传 SESSION_ROOT）行为不变。
   */
  constructor(rootDir = null) {
    const root = rootDir || DATA_DIR
    this.rootDir = root; this.sessionsDir = join(root, 'sessions')
    if (!existsSync(this.sessionsDir)) mkdirSync(this.sessionsDir, { recursive: true })
    // 旧格式一次性迁移（幂等：迁过的会改名成 .migrated，下次不会再碰）
    try { this._migrateLegacy() } catch { /* 迁移失败不影响启动，下次再试 */ }
  }

  /** 会话文件路径。 */
  _path(sid) { return join(this.sessionsDir, `${sid}.jsonl`) }

  /**
   * 把旧的 <sid>.json 迁成 <sid>.jsonl。
   *
   * 只在构造时跑一次；迁完把原文件改名 `.migrated` 而不是删掉 ——
   * 迁移代码万一有 bug，用户的对话还在这儿，能自己打开抢救。
   * 已存在同名 .jsonl 的跳过（说明之前迁过了，或者新会话已经占了这名字）。
   */
  _migrateLegacy() {
    let files
    try { files = readdirSync(this.sessionsDir) } catch { return }
    const legacy = files.filter(f => f.endsWith('.json') && !f.endsWith('.json.bak'))
    if (legacy.length === 0) return
    let ok = 0, failed = 0
    for (const name of legacy) {
      const sid = name.slice(0, -5)
      const src = join(this.sessionsDir, name)
      const dst = this._path(sid)
      if (existsSync(dst)) {
        // 已经迁过了（或新会话占用了这个名字）—— 旧文件改名存档，别留着混淆 list()
        try { renameSync(src, src + '.migrated') } catch {}
        continue
      }
      let data
      try { data = JSON.parse(readFileSync(src, 'utf-8')) }
      catch {
        try { renameSync(src, `${src}.orphaned-${Date.now()}`) } catch {}
        failed++
        continue
      }
      try {
        const { lines } = this._toLines(sid, data)
        const tmp = dst + '.tmp'
        writeFileSync(tmp, lines, 'utf-8')
        renameSync(tmp, dst)          // 原子落位：中途失败不会留半个文件
        renameSync(src, src + '.migrated')
        ok++
      } catch { failed++ }
    }
    try {
      this.logger?.info?.(`[Session] 迁移 ${ok} 个会话到 JSONL${failed ? `，${failed} 个失败（原文件保留）` : ''}`)
    } catch {}
  }

  /** 把完整会话对象转成 JSONL 文本（首行 meta + 每行一条消息）。 */
  _toLines(sid, data) {
    const meta = { __meta: true, sessionId: data?.sessionId || sid }
    for (const k of META_FIELDS) {
      if (k === 'sessionId') continue
      if (data?.[k] !== undefined) meta[k] = data[k]
    }
    const msgs = Array.isArray(data?.messages) ? data.messages : []
    const lines = [JSON.stringify(meta)]
    for (const m of msgs) {
      try { lines.push(JSON.stringify(m)) } catch { /* 循环引用等异常单条跳过，不毁整个文件 */ }
    }
    return { lines: lines.join('\n') + '\n', meta, count: msgs.length }
  }

  /**
   * 全量保存（覆盖）。
   *
   * 【什么时候还用它】元数据变化（/rename、切 provider）、以及 /branch 分叉这种
   * 「历史整体不同」的场景。高频路径（每条消息）请用 append()。
   *
   * 实现是「写临时文件 + 原子改名」，所以中途崩溃不会留下半个文件。
   */
  save(sid, data) {
    const f = this._path(sid)
    // 【这里曾经有个「条数差 > 5 就备份」的判断，已删除】
    // 它的本意是「防止 /clear 后用同一 sid 写入完全不同的对话把旧记录冲掉」，
    // 但实现比的是「磁盘条数 vs 内存条数差多少」—— 正常对话每轮都在增长，
    // 跨过 5 条就触发一次，等于**每几轮就把整个历史复制一份**。
    // 实测一天攒了 47 份同一会话的完整副本（每份 1MB+），把回收站塞满。
    // 而且现在消息走 append 逐条落盘，save() 只在元数据变化/退出时调用，
    // 内容和磁盘上几乎一致，再备份一遍纯属浪费。
    // 真要保历史，用户显式用 /clear-history（走会话回收站 cleared/）。
    try {
      const { lines } = this._toLines(sid, data)
      const tmp = f + '.tmp'
      writeFileSync(tmp, lines, 'utf-8')
      renameSync(tmp, f)
    } catch (e) {
      // 写失败不能静默：调用方以为存住了，实际没有
      try { this.logger?.error?.(`[Session] 保存 ${sid} 失败: ${e?.message || e}`) } catch {}
      throw e
    }
    this.prune(sid)
  }

  /**
   * 追加一条消息 —— **这是高频路径**。
   *
   * O(1)：只往文件末尾写一行，跟历史多长无关。
   * 文件不存在时先写首行 meta（会话第一次落盘）。
   *
   * @param {string} sid
   * @param {object} message 一条消息（原样 JSON 序列化）
   * @returns {boolean} 写入成功与否（失败不抛，调用方多数场景不该被落盘拖垮）
   */
  append(sid, message, initialMeta = {}) {
    const f = this._path(sid)
    try {
      let line
      try { line = JSON.stringify(message) } catch { return false }
      if (!existsSync(f)) {
        // 首次落盘：先补一个最小 meta 行，否则 load 时首行会被当成消息
        const { lines } = this._toLines(sid, { savedAt: new Date().toISOString(), ...initialMeta, sessionId: sid, messages: [message] })
        writeFileSync(f, lines, 'utf-8')
        return true
      }
      const fd = openSync(f, 'r')
      let needsNewline = false
      try {
        const size = statSync(f).size
        if (size > 0) {
          const last = Buffer.alloc(1)
          readSync(fd, last, 0, 1, size - 1)
          needsNewline = last[0] !== 10
        }
      } finally { closeSync(fd) }
      appendFileSync(f, (needsNewline ? '\n' : '') + line + '\n', 'utf-8')
      return true
    } catch (e) {
      try { this.logger?.warn?.(`[Session] 追加 ${sid} 失败: ${e?.message || e}`) } catch {}
      return false
    }
  }

  /** 只更新元数据（不动消息流）—— /rename、开关切换用。 */
  updateMeta(sid, patch) {
    const f = this._path(sid)
    if (!existsSync(f)) return false
    try {
      const raw = readFileSync(f, 'utf-8')
      const nl = raw.indexOf('\n')
      if (nl === -1) return false
      const head = JSON.parse(raw.slice(0, nl))
      if (!head || head.__meta !== true) return false
      const merged = { ...head, ...patch, __meta: true, sessionId: head.sessionId || sid }
      const rest = raw.slice(nl + 1)
      const tmp = f + '.tmp'
      writeFileSync(tmp, JSON.stringify(merged) + '\n' + rest, 'utf-8')
      renameSync(tmp, f)
      return true
    } catch { return false }
  }

  /**
   * 把一份会话文件存进会话回收站（cleared/），格式与 /clear-history 一致。
   *
   * @param {string} sid
   * @param {string} file 源文件路径（.jsonl）
   * @param {string} reason 写进 kind 后缀，便于 /clear-restore 列表里分辨
   * @returns {boolean}
   */
  _backupSession(sid, file, reason = 'session') {
    try {
      const dir = join(this.rootDir, CLEARED_DIR_NAME)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const data = this.load(sid, { quarantine: false })
      if (!data) {
        // 解析不出来（可能正是文件损坏才要淘汰）→ 原样拷贝一份，至少不丢字节
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        copyFileSync(file, join(dir, `${sid}-${reason}-${stamp}.jsonl`))
        this._pruneCleared()
        return true
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      writeFileSync(join(dir, `${sid}-${reason}-${stamp}.json`), JSON.stringify({
        kind: `session-${reason}`,
        clearedAt: new Date().toISOString(),
        sessionId: sid,
        ...data,
        title: data.title ?? null,
        messages: data.messages || [],
      }, null, 2), 'utf-8')
      this._pruneCleared()
      return true
    } catch { return false }
  }

  /** 会话回收站只保留最近 MAX_CLEARED_FILES 份。 */
  _pruneCleared() {
    try {
      const dir = join(this.rootDir, CLEARED_DIR_NAME)
      const files = readdirSync(dir)
        .filter(f => f.endsWith('.json') || f.endsWith('.jsonl'))
        .map(name => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime)
      let excess = files.length - MAX_CLEARED_FILES
      for (const f of files) {
        if (excess-- <= 0) break
        try { unlinkSync(join(dir, f.name)) } catch {}
      }
    } catch {}
  }

  _countLines(f) {
    try { return readFileSync(f, 'utf-8').split('\n').filter(Boolean).length } catch { return 0 }
  }

  // 超出 MAX_SESSION_FILES 时删最旧（mtime 排序）；永不删当前活跃会话。
  // 删除前备份进会话回收站，可 /clear-restore 找回。
  prune(keepSid) {
    try {
      const entries = readdirSync(this.sessionsDir)
        .filter(x => x.endsWith('.jsonl'))
        .map(x => {
          try { return { name: x, sid: x.replace('.jsonl', ''), mtime: statSync(join(this.sessionsDir, x)).mtimeMs } } catch { return null }
        })
        .filter(Boolean)
      if (entries.length <= MAX_SESSION_FILES) return
      entries.sort((a, b) => a.mtime - b.mtime) // 最旧在前
      const drop = entries.slice(0, entries.length - MAX_SESSION_FILES)
      for (const e of drop) {
        if (e.sid === keepSid) continue // 活跃会话永不删
        const full = join(this.sessionsDir, e.name)
        // 会话进会话回收站，不进 trash/（见 _backupSession 注释）
        if (!this._backupSession(e.sid, full, 'auto-prune')) continue
        try { unlinkSync(full) } catch {}
      }
    } catch { /* 清理失败不阻塞保存 */ }
  }

  /**
   * 读取会话：首行 meta + 其余行消息，拼回旧的对象形状。
   *
   * 【单行损坏怎么办】跳过那一行继续读，**不整份作废**。
   * 旧实现是整文件 JSON.parse，一处坏掉全丢；JSONL 一行的损坏只影响一行，
   * 这本身就是换格式带来的可靠性收益。
   * 但如果 meta 行解析不出来，说明文件结构不可信 —— 按原来的做法改名保留。
   */
  load(sid, { quarantine = true } = {}) {
    const f = this._path(sid)
    if (!existsSync(f)) return null
    let raw
    try { raw = readFileSync(f, 'utf-8') } catch { return null }
    const lines = raw.split('\n').filter(Boolean)
    if (lines.length === 0) return { sessionId: sid, messages: [] }

    let meta = null
    let bad = 0
    const messages = []
    for (let i = 0; i < lines.length; i++) {
      let obj
      try { obj = JSON.parse(lines[i]) } catch { bad++; continue }
      if (i === 0 && obj && obj.__meta === true) { meta = obj; continue }
      messages.push(obj)
    }
    if (!meta) {
      // 首行不是 meta：文件结构不对（可能是被外部改过），改名保留 + 返回 null
      if (quarantine) {
        const orphan = `${f}.orphaned-${Date.now()}`
        try { renameSync(f, orphan) } catch {}
        try { this.logger?.warn?.(`[Session] ${sid} 首行不是元数据，文件已保留为 ${orphan}`) } catch {}
      }
      return null
    }
    if (bad > 0) {
      try { this.logger?.warn?.(`[Session] ${sid} 有 ${bad} 行损坏已跳过（其余 ${messages.length} 条正常）`) } catch {}
    }
    const out = { ...meta, messages }
    delete out.__meta
    if (!out.sessionId) out.sessionId = sid
    return out
  }

  /** 列出所有会话 ID（.jsonl）。 */
  list() {
    if (!existsSync(this.sessionsDir)) return []
    try {
      return readdirSync(this.sessionsDir)
        .filter(f => f.endsWith('.jsonl'))
        .map(f => f.replace('.jsonl', ''))
    } catch { return [] }
  }

  /**
   * 按标题找会话（重名保护用）：命中返回 sid，没有返回 null。
   *
   * 分块读完首行：metadata 可能包含很长的待办清单。
   * 读不出/损坏的直接跳过（不阻塞命名）。
   */
  findByTitle(title, excludeSid = null) {
    const want = String(title || '').trim()
    if (!want) return null
    for (const sid of this.list()) {
      if (sid === excludeSid) continue
      const meta = this._readMeta(sid)
      if (meta && String(meta.title || '').trim() === want) return sid
    }
    return null
  }

  /** 只读首行 meta（不解析整个会话）。 */
  _readMeta(sid) {
    const f = this._path(sid)
    const chunks = []
    try {
      const fd = openSync(f, 'r')
      try {
        const buf = Buffer.alloc(4096)
        let n
        while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
          const nl = buf.subarray(0, n).indexOf(10)
          chunks.push(Buffer.from(buf.subarray(0, nl === -1 ? n : nl)))
          if (nl !== -1) break
        }
      } finally { closeSync(fd) }
    } catch { return null }
    const first = Buffer.concat(chunks).toString('utf-8')
    try {
      const o = JSON.parse(first)
      return o && o.__meta === true ? o : null
    } catch { return null }
  }

  latest() {
    const list = this.list(); if (list.length === 0) return null
    const s = list.map(id => {
      try { return { id, mtime: statSync(this._path(id)).mtimeMs } } catch { return null }
    }).filter(Boolean).sort((a,b) => b.mtime - a.mtime)
    return s.length ? s[0].id : null
  }
  /**
   * 最近一次保存的会话，**排除指定 ID**（通常是当前会话）。
   *
   * 【为什么需要】/resume 无参的语义是「切到上一个会话」。
   * 但当前会话每轮对话都会落盘，`latest()` 返回的永远是它自己 ——
   * 无参 /resume 等于原地重载当前会话，用户看到的只是「已恢复 (N 条消息)」，
   * 没有任何切换发生。排除当前 ID 才能拿到真正「上一个」。
   */
  latestExcept(excludeId) {
    const list = this.list().filter(id => id !== excludeId)
    if (list.length === 0) return null
    const s = list.map(id => {
      try { return { id, mtime: statSync(this._path(id)).mtimeMs } } catch { return null }
    }).filter(Boolean).sort((a,b) => b.mtime - a.mtime)
    return s.length ? s[0].id : null
  }
  delete(sid) {
    const f = this._path(sid)
    if (!existsSync(f)) return false
    // 删除前先进会话回收站（/clear-restore 能找回）
    if (!this._backupSession(sid, f, 'before-delete')) return false
    unlinkSync(f); return true
  }
}
