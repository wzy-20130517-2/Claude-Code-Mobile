// /replay 控制进入已保存会话时是否显示历史。

const ON_WORDS = new Set(['on', 'true', '1', '开', '开启', '显示', 'yes'])
const OFF_WORDS = new Set(['off', 'false', '0', '关', '关闭', '隐藏', '不显示', 'no'])

export function makeReplayCommand({ C = {}, config, saveConfig }) {
  const { bold = '', dim = '', reset = '' } = C

  return {
    replay(args = []) {
      const sub = String(args[0] || '').trim().toLowerCase()

      if (!sub || sub === 'status' || sub === 'show') {
        const state = config.replayHistory === true ? '开启' : '关闭'
        return [
          `会话历史显示：${bold}${state}${reset}`,
          `${dim}/replay on${reset} 显示历史 · ${dim}/replay off${reset} 隐藏历史（默认）`,
        ].join('\n')
      }

      const enabled = ON_WORDS.has(sub)
      if (!enabled && !OFF_WORDS.has(sub)) {
        return `未知参数：${args[0]}\n用法：/replay [on|off]`
      }

      try {
        saveConfig({ ...config, replayHistory: enabled })
        config.replayHistory = enabled
      } catch (e) {
        return `保存回放设置失败：${e?.message || e}`
      }

      const state = enabled ? '已开启' : '已关闭'
      return `${bold}${state}${reset}会话历史显示。下次 /load、/resume 或重启续接时生效。`
    },
  }
}
