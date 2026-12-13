// Claude Code Mobile - 简单上下文压缩
import { TraceStore } from '../api/trace.mjs'

// 已移除缓存感知 / 不可变摘要段机制（易引发幻觉）。
// 策略：把稳定前缀压缩成一段普通摘要，保留新鲜尾部；摘要不标"不可变"，后续可整体重写。

// 摘要请求禁用工具前导（对齐官方 compact prompt.ts NO_TOOLS_PREAMBLE）：
// 防止部分模型在摘要任务里尝试调用工具浪费轮次
const NO_TOOLS_PREAMBLE = `CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.

- Do NOT use Read, Bash, Grep, Glob, Edit, Write, or ANY other tool.
- You already have all the context you need in the conversation above.
- Tool calls will be REJECTED and will waste your only turn.
- Output only the final handoff inside a single <summary> block.

`

// 摘要正文不再有字符上限（2026-10-21 取消 SUMMARY_CHAR_LIMIT = 16000）。
// 历史上这个值被 _truncateSummary 用来「超长保尾部」，会把九段结构的前半段砍掉。
// 摘要输出预算（含上游计入输出的思考 token）。
//
// 演化史（别只看数字）：
//   4096   → 思考（reasoning）常把预算吃光，正文为空且 finish_reason=length
//   32768  → 仍会空（这个模型思考长度波动大）
//   384000 → Union Alpha 上实测 HTTP 400（输入+输出上限 262144）
//   131072 → 用户下调
//   65536  → 当前值（用户 2026-09-18 指定）
//
// 摘要固定 effort=none，输出预算与正文长度分开，不按字符截断。
// 配置了 provider.maxOutputTokens 时，API 层仍会进一步夹取。
export const SUMMARY_MAX_TOKENS = 65536
// 【2026-10-20 取消输入截断】
//
// 原来这里是 60000 字符的硬上限，超了用 `.slice(0, LIMIT)` —— **从开头截**。
// 后果是「保留最老的、丢掉最新的」，正好反了：
//   实测一次 /compact 200：完整文本 421260 字符，只送了前 199 条消息（共 1786 条），
//   占 11%。而当天下午做的 claude.js 调研在第 852 条之后 → 一个字都没进摘要，
//   摘要里连「claude.js」这个词都不存在。用户当场发现「你好像完全不知道 claude.js」。
//
// 现在完全不截断，整段送给摘要模型。代价是输入变长（由模型的上下文窗口兜底），
// 收益是摘要不再系统性丢失近期工作。
//
// 注意：原来这里还有一个 SUMMARY_INPUT_CHAR_LIMIT = 60000 的导出，
// 2026-10-20 连同截断逻辑一起删掉了（prompts.mjs 的 {{SUMMARY_INPUT_LIMIT}} 插值也已移除）。
// 别再把它加回来 —— 它存在时只做一件事：把最新工作挡在摘要之外。

const SEGMENT_RE = /^\[缓存摘要段\s+(\d+)\]/
const LEGACY_RE = /^\[历史摘要\]/

// ── microCompact（参考 Claude Code 的做法）─────────────────────────
// 传统压缩把整段对话喂给模型生成摘要：要花一次 API 调用，且 assistant 的
// 推理过程会被压成几句话，信息损失大。
// microCompact 只回收「可再生的工具输出」——文件内容、grep 结果这些随时能重读，
// 留在上下文里纯占地方。对话本体（user 说了什么、assistant 想了什么）一字不动。
// 零 API 调用、纯本地字符串裁剪，因此可以频繁跑。
//
// 【安全前提】只改 tool_result 的 content，tool_use_id 保持原样，
// 所以 assistant 的 tool_use 与之配对关系不断链（Anthropic/Bedrock 对此严格校验）。

// 输出可再生的工具：重跑一次就能拿回同样内容，截断无信息损失
const MICRO_REGENERABLE_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'CodeSearch', 'HashlineRead', 'HashlineGrep',
  'Symbols', 'RepoMap', 'Diagnostics',
  'GitStatus', 'GitDiff', 'GitLog',
  'Bash', 'BashOutput', 'Test',
  'WebFetch', 'WebSearch',
])

// 不可再生 / 不该动：用户的回答、一次性副作用、外部状态快照
const MICRO_NEVER_TOOLS = new Set([
  'AskUserQuestion',   // 用户原话，重问一次答案可能不同
  'TodoWrite',         // 任务状态本身就是要记住的东西
  'Memory',            // 同上
  'ImageGen',          // 生成结果不可复现（同 prompt 出图不同）
  'ViewImage', 'ViewVideo', 'ViewAudio', 'Screencap',  // 多模态，截断会破坏旁路注入
])

const MICRO_DEFAULTS = {
  threshold: 2000,   // content 超过这么多字符才考虑截断
  keepHead: 600,     // 保留开头（通常含结构信息：文件头、命令、匹配摘要）
  keepTail: 300,     // 保留结尾（通常含结论：错误信息、退出码、末尾行）
  protectLast: 6,    // 最新 N 条消息不动（刚拿到的工具结果往往正在用）
}

const MICRO_MARK = '⋯[已回收'

const DEFAULT_POLICY = {
  enabled: false,          // 默认不自动摘要
  minChunkMessages: 8,
  minChunkTokens: 1800,
  maxContextTokens: 1000000,
}

export class CompactService {
  constructor({ api, logger, policy, useStream = () => true } = {}) {
    this.api = api
    this.useStream = useStream
    this.logger = logger || console
    this.policy = { ...DEFAULT_POLICY, ...(policy || {}) }
  }

  setPolicy(policy = {}) { this.policy = { ...this.policy, ...policy }; return this.policy }

  /**
   * 微压缩：只截断可再生的工具输出，不动对话本体，零 API 调用。
   *
   * @param {Array} messages 完整消息数组（不会被原地修改）
   * @param {Object} options { threshold, keepHead, keepTail, protectLast, dryRun }
   * @returns {Object} { messages, changed, reclaimedChars, reclaimedTokens, details[] }
   */
  microCompact(messages, options = {}) {
    const opt = { ...MICRO_DEFAULTS, ...(options || {}) }
    const list = Array.isArray(messages) ? messages : []
    const details = []
    let reclaimedChars = 0

    // 先扫一遍 assistant 的 tool_use，建立 tool_use_id → 工具名 的映射。
    // tool_result 自己不带工具名，必须靠这个反查才知道能不能截。
    const toolNameById = new Map()
    for (const m of list) {
      if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue
      for (const b of m.content) {
        if (b?.type === 'tool_use' && b.id) toolNameById.set(b.id, b.name)
      }
      // OpenAI 形态：tool_calls[].id + function.name
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (tc?.id) toolNameById.set(tc.id, tc.function?.name)
        }
      }
    }

    const protectFrom = Math.max(0, list.length - opt.protectLast)

    const shrink = (text, toolName) => {
      const s = String(text ?? '')
      if (s.length <= opt.threshold) return null
      const head = s.slice(0, opt.keepHead)
      const tail = s.slice(-opt.keepTail)
      const cut = s.length - opt.keepHead - opt.keepTail
      if (cut <= 0) return null
      return `${head}\n\n${MICRO_MARK} ${cut} 字符：${toolName || '工具'}输出可重跑获取]\n\n${tail}`
    }

    const out = list.map((msg, idx) => {
      if (idx >= protectFrom) return msg   // 尾部保护区

      // Anthropic 形态：user 消息里的 tool_result 块
      if (Array.isArray(msg?.content)) {
        let touched = false
        const content = msg.content.map(block => {
          if (block?.type !== 'tool_result') return block
          if (block._vision) return block          // 多模态旁路，别碰
          const name = toolNameById.get(block.tool_use_id)
          if (name && MICRO_NEVER_TOOLS.has(name)) return block
          if (name && !MICRO_REGENERABLE_TOOLS.has(name)) return block
          if (typeof block.content !== 'string') return block
          const next = shrink(block.content, name)
          if (!next) return block
          reclaimedChars += block.content.length - next.length
          details.push({ tool: name, before: block.content.length, after: next.length })
          touched = true
          // 保住 tool_use_id 与 is_error，只换 content → 配对不断链
          return { ...block, content: next }
        })
        if (touched) return { ...msg, content }
        return msg
      }

      // OpenAI 形态：role:'tool' 的独立消息
      if (msg?.role === 'tool' && typeof msg.content === 'string') {
        const name = toolNameById.get(msg.tool_call_id)
        if (name && MICRO_NEVER_TOOLS.has(name)) return msg
        if (name && !MICRO_REGENERABLE_TOOLS.has(name)) return msg
        const next = shrink(msg.content, name)
        if (!next) return msg
        reclaimedChars += msg.content.length - next.length
        details.push({ tool: name, before: msg.content.length, after: next.length })
        return { ...msg, content: next }
      }

      return msg
    })

    return {
      messages: opt.dryRun ? list : out,
      changed: details.length,
      reclaimedChars,
      reclaimedTokens: Math.ceil(reclaimedChars / 3),
      details,
    }
  }

  analyze(messages, options = {}) {
    const policy = { ...this.policy, ...(options.policy || {}) }
    const keepLast = Math.max(1, Number(options.keepLast) || 10)
    const lastPromptTokens = Number(options.lastPromptTokens || options.lastUsage?.promptTokens || 0)
    const maxContext = Number(options.maxContextTokens || policy.maxContextTokens)
    const pressure = maxContext > 0 && lastPromptTokens > 0 ? lastPromptTokens / maxContext : 0
    const fresh = messages
    const chunk = fresh.length > keepLast ? fresh.slice(0, -keepLast) : []
    const tail = fresh.slice(Math.max(0, fresh.length - keepLast))
    const chunkTokens = this._estimateTokens(chunk)
    const tailTokens = this._estimateTokens(tail)
    const estimatedSummaryTokens = Math.max(120, Math.min(500, Math.ceil(chunkTokens * 0.12)))
    const enoughChunk = chunk.length >= policy.minChunkMessages || chunkTokens >= policy.minChunkTokens
    const hardPressure = pressure >= 0.94
    let recommendation = 'defer'
    let reason = '待压缩块太小或上下文压力不足'
    if (!chunk.length) { recommendation = 'noop'; reason = '没有可压缩的旧消息' }
    else if (hardPressure) { recommendation = 'compact'; reason = '接近上下文硬上限，必须压缩' }
    else if (options.force) { recommendation = 'compact'; reason = '用户强制压缩' }
    else if (!enoughChunk) { reason = '待压缩块太小，摘要成本不划算' }
    else if (pressure >= 0.82) { recommendation = 'compact'; reason = '上下文压力超过软阈值' }
    return {
      recommendation, reason, keepLast,
      freshMessages: fresh.length,
      chunkMessages: chunk.length, chunkTokens, tailTokens,
      lastPromptTokens, pressure, maxContextTokens: maxContext,
      estimatedSummaryTokens, policy,
    }
  }

  async compact(messages, options = {}) {
    const abortSignal = options.abortSignal || null
    const throwIfAborted = () => {
      if (abortSignal?.aborted) throw new Error('CompactAborted')
    }
    const analysis = this.analyze(messages, options)
    if (analysis.recommendation === 'noop') return { messages, summary:null, compacted:false, strategy:'noop', analysis }
    if (analysis.recommendation !== 'compact') return { messages, summary:null, compacted:false, strategy:'deferred', analysis }

    const toSummarize = messages.slice(0, -analysis.keepLast)
    const toKeep = messages.slice(-analysis.keepLast)
    if (!toSummarize.length) return { messages, summary:null, compacted:false, strategy:'noop', analysis }

    throwIfAborted()
    const originalTokens = analysis.chunkTokens
    const strategy = options.summarize === false ? 'fallback_digest' : 'summary'
    // 失败不能当作输入过长来删消息重试，更不能用机械摘要覆盖原历史。
    const summary = options.summarize === false
      ? this._fallbackDigest(toSummarize)
      : await this.summarizeMessages(toSummarize, options.customInstruction, abortSignal)
    throwIfAborted()

    // 【2026-10-21 摘要不截断】
    //
    // 原来这里过 _truncateSummary(..., 16000)，超长就「按段落边界截断保尾部」。
    // 后果是长摘要的前半段（Primary Request / Key Concepts / Files）被砍掉，
    // 只留最后的 Current Work —— 而那几段恰恰是后续工作最需要的背景。
    // 实测一次 /compact 生成 23000+ 字符，被砍到 16000，丢了约 1/3。
    // 摘要本身就是「历史信息的浓缩」，再截一次等于二次有损压缩，没有理由。
    // 现在原样保留完整摘要（token 成本由压缩本身已经换取，不该在这里省）。
    let trimmed = this._formatSummary(summary)
    if (!trimmed || trimmed === 'Summary:' || trimmed.startsWith('<analysis>')) throw new Error('未收到有效摘要，原历史未替换')

    // compact 差集重注入：列出被摘要的消息里通过 Read/Grep/Glob 等读过的文件路径。
    // 压缩后模型引用这些路径时直接引摘要中的内容，不重复 Read。
    // 对照官方 context-collapse：读过的文件不再重注入附件，摘要默认省 ~25K tokens/次。
    const readPaths = toSummarize
      .flatMap(m => Array.isArray(m.content) ? m.content : [m.content])
      .filter(b => b?.type === 'tool_use')
      .filter(b => ['Read', 'Grep', 'Glob', 'LS', 'HashlineGrep'].includes(b?.name))
      .map(b => b?.input?.file_path || b?.input?.pattern || b?.input?.path)
      .filter(Boolean)
    // 保留尾部里已读过这些文件→不再重复读
    const keepPaths = new Set(
      toKeep.flatMap(m => Array.isArray(m.content) ? m.content : [m.content])
        .filter(b => b?.type === 'tool_use')
        .map(b => b?.input?.file_path || b?.input?.pattern || b?.input?.path)
        .filter(Boolean)
    )
    const lostPaths = [...new Set(readPaths)].filter(lp => !keepPaths.has(lp)).slice(0, 60)
    if (lostPaths.length) {
      trimmed += '\n\n【compact 前已读过的文件，以下内容已在摘要中，直接引用即可：】\n'
        + lostPaths.join(', ')
    }

    const segment = {
      role: 'user',
      content: `[历史摘要]\n${trimmed}`,
    }
    const result = [segment, ...toKeep]
    this.logger.info?.(`[Compact] ${toSummarize.length} 条 / ~${originalTokens} tokens → 摘要段 / ~${this._estimateTokens([segment])} tokens；保留最后 ${toKeep.length} 条 (${strategy})`)
    return { messages:result, summary:trimmed, compacted:true, strategy, originalTokens, analysis }
  }

  status(messages, options = {}) { return this.analyze(messages, options) }

  _isSummary(message) {
    const text = this._getText(message).trim()
    return SEGMENT_RE.test(text) || LEGACY_RE.test(text)
  }
  // 对齐官方 formatCompactSummary：剥离 <analysis> 草稿区，<summary> 标签换成可读标题
  _formatSummary(summary) {
    let s = String(summary)
    s = s.replace(/<analysis>[\s\S]*?<\/analysis>/, '')
    const m = s.match(/<summary>([\s\S]*?)<\/summary>/)
    if (m) s = s.replace(/<summary>[\s\S]*?<\/summary>/, `Summary:\n${(m[1] || '').trim()}`)
    s = s.replace(/\n{3,}/g, '\n\n')
    return s.trim()
  }


  _estimateTokens(messages) {
    // 图片按视觉成本粗估，不能把整个 base64 当文本算进压缩后的水位。
    let images = 0
    const text = JSON.stringify(messages || [], (_, value) => {
      if (value?.type !== 'image_url') return value
      images++
      return null
    })
    return Math.ceil(text.length / 4) + images * 1500
  }

  _getText(m) {
    if (typeof m?.content === 'string') return m.content
    if (Array.isArray(m?.content)) return m.content.map(b => b.type === 'text' ? b.text : '').join(' ')
    return ''
  }
  _fallbackDigest(messages) {
    const lines = []
    for (const m of messages) {
      const text = this._getText(m).replace(/\s+/g, ' ').trim()
      if (text) lines.push(`${m.role === 'user' ? '用户' : '助手'}: ${text.slice(0,260)}`)
      if (lines.length >= 12) break
    }
    return `未调用摘要模型的保守摘要：\n${lines.join('\n')}`
  }

  // 剥掉历史中已有的 [历史摘要] 前缀，避免摘要套娃（实测会出现
  // 「用户: [历史摘要] <!-- 历史对话已中断 -->」这种把上次压缩产物当用户原话的情况）
  _stripNestedSummary(text) {
    return String(text)
      .replace(/^\[历史摘要\]\s*/g, '')
      .replace(/未调用摘要模型的保守摘要：\s*/g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .trim()
  }

  async summarizeMessages(messages, customInstruction = null, abortSignal = null) {
    const throwIfAborted = () => {
      if (abortSignal?.aborted) throw new Error('CompactAborted')
    }
    const text = messages.map(m => {
      const role = m.role === 'user' ? '用户' : '助手'
      if (typeof m.content === 'string') return `${role}: ${m.content}`
      if (Array.isArray(m.content)) return `${role}: ` + m.content.map(b => {
        if (b.type === 'text') return b.text
        // 【工具调用参数与结果同样不截断】
        //
        // 原来这里各砍一刀（参数 200、结果 240 字符）。对「读代码」类工作这是致命的：
        // 一条 `sed -n '1572150,1572200p' claude.js` 的输出约 3000 字符，
        // 砍到 240 只剩一行开头 —— 摘要模型根本看不到查到了什么，
        // 于是「今天调研过 claude.js」这件事在摘要里彻底消失。
        if (b.type === 'tool_use') return `[调用工具: ${b.name}(${JSON.stringify(b.input)})]`
        if (b.type === 'tool_result') {
          const result = Array.isArray(b.content) ? b.content.map(p => p.text ?? `[${p.type}]`).join('\n') : String(b.content)
          return `[工具结果${b.is_error?'(错误)':''}: ${result}]`
        }
        return `[${b.type}]`
      }).join(' ')
      return `${role}: `
    }).map(s => this._stripNestedSummary(s)).filter(Boolean).join('\n\n')
    const instruction = customInstruction
      ? `${customInstruction}\n\n${text}`
      : `${NO_TOOLS_PREAMBLE}

你的任务：为接下来的对话生成一份详细的交接摘要，让另一个 LLM 能无缝继续工作。摘要要完整保留继续开发所需的技术细节、代码模式和架构决策。

只输出最终的 <summary> 摘要，不输出草稿。按历史末尾的事实区分已完成和待办，包含以下九个部分：

1. Primary Request and Intent：详细记录用户的所有明确请求和意图
2. Key Technical Concepts：列出重要的技术概念、技术栈和框架
3. Files and Code Sections：枚举查看/修改/创建的文件和代码段，附关键代码片段，说明该文件为何重要
4. Errors and fixes：列出的所有错误及修复方式，特别是用户纠正过的地方
5. Problem Solving：已解决的问题和进行中的排查
6. All user messages：列出全部非工具结果的用户消息原文（这对理解用户反馈和意图变化至关重要）
7. Pending Tasks：用户明确要求但尚未完成的任务
8. Current Work：精确描述摘要请求前正在做什么（含文件名和代码片段）
9. Optional Next Step：与最近工作直接相关的下一步。必须引用最近对话的原文证明任务接续点，防止任务漂移。若上一任务已结束，不要自作主张列新步骤

输出格式：
<summary>
1. Primary Request and Intent: ...
...
9. Optional Next Step: ...
</summary>

如果有额外的摘要指令（如用户自定义关注点），优先遵循这些指令。

${text}`
    throwIfAborted()
    const api = this.api.clone?.({ noTools: true, maxRetries: 1 }) ?? this.api
    const trace = new TraceStore({ logger: this.logger })
    const startedAt = Date.now()
    const stats = { chunks: 0, bytes: 0, events: 0, reasoningEvents: 0, textEvents: 0, textChars: 0, firstByteMs: null, firstEventMs: null, lastActivityMs: null }
    const controller = new AbortController()
    const request = {
      system: '你是上下文摘要助手。只总结给定的历史对话块。完成事项不得写成待办；没有原文证据不得制造未完成项或下一步。不得编造完成状态。',
      messages: [{ role: 'user', content: instruction }], tools: [],
      maxTokens: SUMMARY_MAX_TOKENS, thinkingEffort: 'none', signal: controller.signal,
    }
    const stream = this.useStream() && typeof api.createMessageStream === 'function'
    const totalMs = this.policy.summaryTimeoutMs ?? 600000
    const idleMs = this.policy.summaryIdleMs ?? 300000
    trace.emit('run_start', {
      kind: 'compact', message_count: messages.length, input_bytes: Buffer.byteLength(instruction),
      model: api.model, protocol: api.protocol, stream, max_tokens: request.maxTokens,
      idle_ms: stream ? idleMs : null, total_ms: totalMs,
    })
    let idleTimer, totalTimer, cancel
    let finished = false
    request.onStreamActivity = bytes => {
      if (finished) return
      const elapsed = Date.now() - startedAt
      stats.chunks++
      stats.bytes += bytes
      stats.lastActivityMs = elapsed
      if (stats.firstByteMs === null) {
        stats.firstByteMs = elapsed
        trace.emit('compact_first_byte', { duration_ms: elapsed, bytes })
      }
      idleTimer?.refresh()
    }
    const stopped = new Promise((_, reject) => {
      cancel = () => reject(new Error('CompactAborted'))
      abortSignal?.addEventListener('abort', cancel, { once: true })
      totalTimer = setTimeout(() => reject(new Error(`摘要超时（总耗时超过 ${totalMs / 1000} 秒）`)), totalMs)
      if (stream) idleTimer = setTimeout(() => reject(new Error(`摘要超时（连续 ${idleMs / 1000} 秒没有输出）`)), idleMs)
    })
    const collect = async () => {
      let out = '', reason
      if (stream) {
        for await (const event of api.createMessageStream(request)) {
          if (controller.signal.aborted) throw new Error('CompactAborted')
          idleTimer.refresh()
          const elapsed = Date.now() - startedAt
          stats.events++
          stats.lastActivityMs = elapsed
          if (stats.firstEventMs === null) {
            stats.firstEventMs = elapsed
            trace.emit('compact_first_event', { duration_ms: elapsed, type: event.type })
          }
          if (event.type === 'parse_error') throw new Error(event.error || '摘要流解析失败')
          if (event.type === 'reasoning' && event.text) stats.reasoningEvents++
          if (event.type === 'text' && event.text) {
            stats.textEvents++
            stats.textChars += event.text.length
            out += event.text
          }
          if (event.type === 'done') {
            if (event.error) throw new Error(event.error)
            reason = event.reason
            break
          }
        }
        if (!reason && !out.trimEnd().endsWith('</summary>')) throw new Error('摘要流中断，未收到结束标记')
      } else {
        const response = await api.createMessage(request)
        const choice = response?.choices?.[0]
        out = choice?.message?.content || ''
        reason = choice?.finish_reason
      }
      if (reason && reason !== 'stop') throw new Error(`摘要未完成（${reason}）`)
      if (!out.trim() || (out.includes('<summary>') && !/<summary>\s*\S[\s\S]*?<\/summary>/.test(out))) throw new Error('摘要为空或不完整')
      return out.trim()
    }
    try {
      const result = await Promise.race([collect(), stopped])
      trace.end({ status: 'completed', ...stats })
      return result
    } catch (e) {
      const error = abortSignal?.aborted ? new Error('CompactAborted') : e
      const phase = api._lastPhase || {}
      const httpStatus = error?.statusCode || Number(String(error?.message || '').match(/^HTTP (\d{3})/)?.[1]) || phase.status || null
      trace.end({ status: abortSignal?.aborted ? 'interrupted' : 'failed', error_name: error?.name || 'Error', error_code: error?.code || null, http_status: httpStatus, phase: phase.phase || null, ...stats })
      throw error
    } finally {
      finished = true
      clearTimeout(idleTimer)
      clearTimeout(totalTimer)
      abortSignal?.removeEventListener('abort', cancel)
      controller.abort()
    }
  }
}

export { DEFAULT_POLICY as DEFAULT_CACHE_AWARE_POLICY }
