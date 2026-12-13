// Claude Code Mobile - 跨文件 Undo（持久化索引）
// 索引: undo-index.json；快照内容: 同目录独立文件
// 快照目录与工作区无关，不能据此判断被编辑文件所属的 Git 仓库。
import { existsSync, writeFileSync, readFileSync, mkdirSync, unlinkSync, statSync, chmodSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve, basename, dirname } from 'node:path'
import { atomicWrite } from '../infra/atomic.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { DATA_DIR } from '../infra/paths.mjs'

// 50 太少：一轮多文件改动（MultiEdit + 几次 Write）就能吃掉十几条，
// 密集开发时几分钟满一轮，想回退到半小时前的状态就已经被清掉了。
// 快照都是文本文件，300 条量级的磁盘占用可以忽略。
const MAX_SNAPSHOTS = 300
const TTL_MS = 7 * 24 * 60 * 60 * 1000  // 7 天

function defaultUndoRoot() {
  // 【2026-10-03】原来指向源码内的 .claude-code-mobile/undo ——
  // 用户要求源码与数据分离，改到家目录（core/paths.mjs 统一解析）。
  return join(DATA_DIR, 'undo')
}

export class MultiUndoStore {
  constructor(rootDir = defaultUndoRoot()) {
    this.rootDir = resolve(rootDir)
    this.indexFile = join(this.rootDir, 'undo-index.json')
    if (!existsSync(this.rootDir)) mkdirSync(this.rootDir, { recursive: true })
    this.snapshots = []
    this.groupDepth = 0
    this.groupEnd = null
    this._loadIndex()
  }

  init() {
    if (!this.indexError) this._saveIndex(this.snapshots)
  }

  _resolveSnapshotFile(entryPath) {
    if (!entryPath) return null
    if (existsSync(entryPath)) return entryPath
    const abs1 = resolve(entryPath)
    if (existsSync(abs1)) return abs1
    const abs2 = join(this.rootDir, basename(entryPath))
    if (existsSync(abs2)) return abs2
    return null
  }

  _loadIndex() {
    try {
      if (!existsSync(this.indexFile)) return
      const { snapshots } = JSON.parse(readFileSync(this.indexFile, 'utf8'))
      if (!Array.isArray(snapshots)) throw new Error('缺少 snapshots 数组')
      const entries = []
      let group = null
      const closeGroup = end => {
        if (!group) return
        if (entries.at(-1) === group) entries.pop()
        else entries.push(end ?? { type: 'group_end', timestamp: entries.at(-1).timestamp })
        group = null
      }
      for (const s of snapshots) {
        if (s.type === 'group_start') {
          closeGroup()
          entries.push(s)
          group = s
        } else if (s.type === 'group_end') {
          closeGroup(s)
        } else if (s.type === 'file' && s.path && s.file) {
          // 缺失的快照不能从组中剔除，否则重载后会把不完整的恢复当成成功。
          entries.push({ ...s, path: resolve(s.path), file: this._resolveSnapshotFile(s.file) ?? s.file })
        } else {
          throw new Error('无效的快照记录')
        }
      }
      closeGroup()
      this.snapshots = entries
    } catch (e) {
      this.indexError = new Error(`撤销索引读取失败，原索引已保留：${e.message}`)
    }
  }

  _commitIndex(snapshots) {
    if (this.indexError) throw this.indexError
    atomicWrite(this.indexFile, JSON.stringify({ snapshots, savedAt: Date.now() }))
    this.snapshots = snapshots
  }

  _deleteSnapshotFile(snapshotPath) {
    try { if (snapshotPath && existsSync(snapshotPath)) unlinkSync(snapshotPath) } catch {}
  }

  _saveIndex(entries) {
    // 保留期和数量限制都按整个操作淘汰，单个大组不能只保留后半组。
    const cutoff = Date.now() - TTL_MS
    let count = 0
    let start = entries.length
    while (start > 0) {
      let i = start - 1
      const grouped = entries[i].type === 'group_end'
      if (grouped) {
        while (i > 0 && entries[i - 1].type === 'file') i--
        i--
      }
      const size = start - i - (grouped ? 2 : 0)
      if (entries[start - 1].timestamp < cutoff || (count && count + size > MAX_SNAPSHOTS)) break
      count += size
      start = i
    }
    if (start === 0 && entries === this.snapshots) return
    this._commitIndex(entries.slice(start))
    for (const s of entries.slice(0, start)) {
      if (s.type === 'file') this._deleteSnapshotFile(s.file)
    }
  }

  beginGroup() {
    this.groupDepth++
  }

  saveSnapshot(filePath, content, note = '', newContent) {
    this.saveBatch([{ abs: filePath, oldContent: content, newContent }], note)
  }

  // null 表示此前文件不存在，区别于内容为空的已有文件。
  saveBatch(changes, note = '', commit = null) {
    if (this.indexError) throw this.indexError
    const timestamp = Date.now()
    const next = this.snapshots.slice()
    const grouped = this.groupDepth > 0 || changes.length > 1
    if (grouped) {
      if (this.groupDepth && this.groupEnd && next.at(-1) === this.groupEnd) next.pop()
      else next.push({ type: 'group_start', timestamp })
    }
    const created = []
    try {
      for (const { abs, oldContent, newContent } of changes) {
        const requestedPath = resolve(abs)
        const adding = oldContent === null
        const path = adding ? join(realpathSync(dirname(requestedPath)), basename(requestedPath)) : realpathSync(requestedPath)
        const file = join(this.rootDir, `${timestamp}_${randomUUID()}`)
        const entry = {
          type: 'file', path, file, timestamp,
          ...(adding ? { created: true } : { mode: statSync(path).mode & 0o7777 }),
          ...(requestedPath !== path ? { requestedPath } : {}),
          note: String(note || '').replace(/\s+/g, ' ').trim().slice(0, 100),
        }
        if (adding || (newContent != null && grouped && next.some(s => s.path === path && s.created))) {
          entry.afterHash = createHash('sha256').update(newContent).digest('hex')
        }
        writeFileSync(file, oldContent ?? '', { encoding: 'utf-8', flag: 'wx' })
        created.push(file)
        next.push(entry)
      }
      if (grouped) next.push({ type: 'group_end', timestamp })
      commit?.()
      this._saveIndex(next)
    } catch (e) {
      for (const file of created) this._deleteSnapshotFile(file)
      throw e
    }
    if (this.groupDepth) this.groupEnd = next.at(-1)
  }

  endGroup() {
    if (this.groupDepth > 0 && --this.groupDepth === 0) this.groupEnd = null
  }

  _prepareRestore(entry, last = entry) {
    const { path, requestedPath, created, mode } = entry
    const snap = this._resolveSnapshotFile(entry.file)
    if (!snap) throw new Error(`快照不存在：${entry.file}，未恢复文件`)
    if (requestedPath && realpathSync(requestedPath) !== path) {
      throw new Error(`符号链接目标已改变：${requestedPath}，未恢复文件`)
    }
    const target = lstatSync(path, { throwIfNoEntry: false })
    if ((target && !target.isFile()) || realpathSync(dirname(path)) !== dirname(path)) {
      throw new Error(`快照目标已改变或为符号链接：${path}，未恢复文件`)
    }
    if (created) {
      if (target && createHash('sha256').update(readFileSync(path)).digest('hex') !== last.afterHash) {
        throw new Error(`新建文件已被修改，拒绝删除：${path}`)
      }
      return () => { if (target) unlinkSync(path) }
    }
    const content = readFileSync(snap)
    return () => {
      atomicWrite(path, content)
      if (Number.isInteger(mode)) chmodSync(path, mode)
    }
  }

  restoreSnapshot(snapshotPath) {
    if (this.indexError) throw this.indexError
    const entry = this.snapshots.find(s => s.type === 'file' && s.file === snapshotPath)
    if (!entry) throw new Error(`快照不存在：${snapshotPath}`)
    this._prepareRestore(entry)()
  }

  undo() {
    if (this.indexError) throw this.indexError
    const last = this.snapshots.at(-1)
    if (!last) return []
    if (last === this.groupEnd) throw new Error('当前编辑组尚未结束，请稍后撤销')
    let start = this.snapshots.length - 1
    if (last.type === 'group_end') {
      while (start > 0 && this.snapshots[start - 1].type === 'file') start--
      if (this.snapshots[start - 1]?.type !== 'group_start') throw new Error('撤销组缺少起始记录，未恢复文件')
      start--
    }
    const files = this.snapshots.slice(start).filter(s => s.type === 'file')
    // 同一路径只需恢复组内第一次编辑前的内容，不能把中间版本再写回去。
    const targets = new Map()
    const lastByPath = new Map(files.map(s => [s.path, s]))
    for (const s of files) {
      if (!targets.has(s.path)) targets.set(s.path, this._prepareRestore(s, lastByPath.get(s.path)))
    }
    const results = []
    for (const [path, restore] of [...targets].reverse()) {
      restore()
      results.push(`回滚: ${path}`)
    }
    this._commitIndex(this.snapshots.slice(0, start))
    for (const s of files) this._deleteSnapshotFile(s.file)
    return results
  }

  // 默认值跟着 MAX_SNAPSHOTS 走：留 50 的话存了 300 条也只能列出最近 50 条，
  // 等于上限提了但看不到。
  listSnapshots(maxCount = MAX_SNAPSHOTS) {
    if (this.indexError) throw this.indexError
    if (maxCount <= 0) return []
    const files = this.snapshots.filter(s => s.type === 'file')
    return files.slice(-maxCount).map(s => ({
      file: s.path,
      snapshotPath: s.file,
      created: s.created === true,
      timestamp: new Date(s.timestamp).toLocaleString(),
      note: s.note,
    }))
  }

  getSnapshotCount() {
    return this.snapshots.filter(s => s.type === 'file').length
  }

  getRootDir() {
    return this.rootDir
  }
}
