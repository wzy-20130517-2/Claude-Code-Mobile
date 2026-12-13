import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, resolve } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { MAX_VIDEO_BYTES, isVideoPath, videoMimeType } from './image.mjs'

const audioFormats = new Set(['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'amr', 'aiff', 'wma', 'weba'])
const mimeFormats = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp4', 'm4a'], ['audio/x-wav', 'wav'],
  ['audio/webm', 'webm'], ['audio/x-m4a', 'm4a'], ['audio/wav', 'wav'], ['audio/ogg', 'ogg'], ['audio/pcm', 'pcm'],
])
const responseAudioTypes = new Map([
  ['wav', 'audio/wav'], ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'],
  ['webm', 'audio/webm'], ['weba', 'audio/webm'], ['ogg', 'audio/ogg'], ['oga', 'audio/ogg'], ['pcm', 'audio/pcm'],
])
const exec = promisify(execFile)
const MAX_VIDEO_READ_BYTES = 50 * 1024 * 1024
export const AUDIO_DISABLED = '当前 Provider 未开启音频输入，已拒绝发送音频。请用 /config audio on 开启。'

export function mediaKind(path, mime = '') {
  const ext = extname(path).slice(1).toLowerCase()
  if (mime.startsWith('audio/') || audioFormats.has(ext) || ext === 'pcm' || (ext === 'webm' && mime === 'audio/webm')) return 'audio'
  if (isVideoPath(path) || mime.startsWith('video/')) return 'video'
  return null
}

// 只解析原始用户输入，不扫描历史、命令记录、hook 或其他文件注入的文本。
export function mediaPaths(text, cwd = process.cwd(), { refsOnly = false } = {}) {
  const paths = new Set()
  for (const match of text.matchAll(/(?:^|\s)(@?)(?:"([^"\n]+)"|'([^'\n]+)'|(\S+))(?=\s|$)/g)) {
    const [, ref, quoted, single, token] = match
    const name = quoted || single || token
    if (!mediaKind(name) || (!ref && (refsOnly || !/^(?:~|\.{1,2})?\//.test(name)))) continue
    const path = resolve(cwd, name.replace(/^~\//, `${homedir()}/`))
    if (ref || existsSync(path)) paths.add(path)
  }
  return [...paths]
}

export function isNativeMedia(block) {
  return block?.type === 'input_video_reference' || block?.type === 'input_audio'
}

export function assertNativeMedia(kind, provider) {
  if (provider?.[kind] !== true) {
    throw new Error(kind === 'audio' ? AUDIO_DISABLED : '当前 Provider 未开启原生视频，请重新用 ViewVideo 抽帧。')
  }
  if (provider.protocol === 'anthropic') {
    throw new Error(`Anthropic Messages 不支持原生${kind === 'audio' ? '音频' : '视频'}输入，请使用支持该模态的 OpenAI 兼容接口。`)
  }
}

export function loadNativeMedia(path, kind, provider, mime = '') {
  assertNativeMedia(kind, provider)
  const stat = statSync(path)
  if (!stat.isFile() || !stat.size) throw new Error(`不是有效的媒体文件: ${path}`)
  const limit = kind === 'video' ? MAX_VIDEO_BYTES : 25 * 1024 * 1024
  if (stat.size > limit) throw new Error(`文件过大，上限 ${limit / 1048576}MB: ${path}`)
  if (kind === 'video') {
    const type = videoMimeType(path) || mime
    if (!/^video\/[a-z0-9.+-]+$/i.test(type)) throw new Error(`不支持的视频格式: ${path}`)
    return { type: 'input_video_reference', execution: 'client', video_id: `video_${randomUUID()}`, _path: path }
  }
  let format = extname(path).slice(1).toLowerCase()
  if (!audioFormats.has(format) && format !== 'pcm' && format !== 'webm') format = mimeFormats.get(mime) || mime.split('/')[1]
  if (!format) throw new Error(`不支持的音频格式: ${path}`)
  let data
  if (!responseAudioTypes.has(format)) {
    try {
      data = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', path, '-vn', '-f', 'mp3', 'pipe:1'], { maxBuffer: limit, timeout: 60000 })
      format = 'mp3'
    } catch { throw new Error('音频转换失败，请提供 WAV 或 MP3 文件。') }
  } else {
    data = readFileSync(path)
  }
  return {
    type: 'input_audio',
    audio_url: `data:${responseAudioTypes.get(format)};base64,${data.toString('base64')}`,
    ...(format === 'pcm' ? { format: { type: 'audio/pcm', sample_rate: 16000 } } : {}),
  }
}

export async function videoMetadata(path, signal) {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', path,
  ], { signal: signal || undefined, timeout: 30000, maxBuffer: 1024 * 1024 })
  const info = JSON.parse(stdout)
  const stream = info.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const duration = Number(info.format?.duration || stream?.duration)
  const [num, den] = String(stream?.avg_frame_rate || '0/1').split('/').map(Number)
  const rate = num / den
  if (!stream || !(duration > 0) || !(rate > 0)) throw new Error('无法读取视频的时长、画面或帧率')
  const rotation = Number(stream.side_data_list?.find(s => s.rotation != null)?.rotation || stream.tags?.rotate || 0)
  const rotated = Math.abs(rotation % 180) === 90
  return {
    duration_seconds: duration,
    width: rotated ? stream.height : stream.width,
    height: rotated ? stream.width : stream.height,
    source_fps: rate,
    has_audio: info.streams.some(s => s.codec_type === 'audio'),
  }
}

function wavFromPcm(pcm) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(24000, 24)
  header.writeUInt32LE(48000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export async function readVideoSegment(path, metadata, call, signal, remaining = MAX_VIDEO_READ_BYTES) {
  const start = call.start_seconds
  const stop = call.end_seconds
  if (typeof start !== 'number' || typeof stop !== 'number' || !Number.isFinite(start) || !Number.isFinite(stop)) return 'Specify a finite start and end time.'
  const end = Math.min(stop, metadata.duration_seconds)
  if (start < 0 || end <= start) return 'Specify a valid start and end time within the video.'
  if (!Array.isArray(call.modalities) || !call.modalities.length || call.modalities.some(x => x !== 'frames' && x !== 'audio')) return 'Specify frames or audio as the requested modalities.'
  const output = {}
  try {
    if (call.modalities.includes('frames')) {
      const options = call.frames
      const fps = Number(options?.fps)
      const count = Math.ceil((end - start) * fps - 1e-9)
      if (!(fps > 0) || !Number.isFinite(fps) || count < 1 || count > 16384) return 'Choose a positive frame rate and at most 16384 frames.'
      if (remaining <= 0) return 'The requested media exceeds the inline limit. Try a shorter interval or smaller frames.'
      const filters = [`fps=fps=${fps}:start_time=0:round=up`]
      if (options.crop) {
        const { x, y, width, height } = options.crop
        if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > metadata.width || y + height > metadata.height) return 'Choose a crop inside the video dimensions.'
        filters.push(`crop=${width}:${height}:${x}:${y}:exact=1`)
      }
      if (options.size) {
        const { width, height } = options.size
        if (![width, height].every(Number.isInteger) || width <= 0 || height <= 0 || width * height > 178956970) return 'Choose valid output frame dimensions.'
        filters.push(`scale=${width}:${height}`)
      }
      const { stdout } = await exec('ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-ss', String(start), '-i', path,
        '-t', String(end - start), '-an', '-vf', filters.join(','), '-frames:v', String(count),
        '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1',
      ], { encoding: 'buffer', maxBuffer: MAX_VIDEO_READ_BYTES, timeout: 120000, signal: signal || undefined })
      const frames = []
      let offset = 0
      while (offset < stdout.length) {
        const begin = stdout.indexOf(Buffer.from([0xff, 0xd8]), offset)
        const finish = begin < 0 ? -1 : stdout.indexOf(Buffer.from([0xff, 0xd9]), begin + 2)
        if (finish < 0) break
        const image_url = `data:image/jpeg;base64,${stdout.subarray(begin, finish + 2).toString('base64')}`
        remaining -= image_url.length
        if (remaining < 0) return 'The requested media exceeds the inline limit. Try a shorter interval or smaller frames.'
        frames.push({ timestamp_seconds: start + frames.length / fps, image_url })
        offset = finish + 2
      }
      if (!frames.length) return 'No frames could be decoded in this interval.'
      output.frames = frames
    }
    if (call.modalities.includes('audio')) {
      if (!metadata.has_audio) return 'This video has no audio track.'
      const expected = Math.round((end - start) * 24000) * 2
      if (expected > MAX_VIDEO_READ_BYTES || 4 * Math.ceil((expected + 44) / 3) + 22 > remaining) return 'This audio segment is too large. Try a shorter interval.'
      const { stdout } = await exec('ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', path, '-ss', String(start),
        '-t', String(end - start), '-vn', '-ac', '1', '-ar', '24000', '-af', 'apad',
        '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
      ], { encoding: 'buffer', maxBuffer: MAX_VIDEO_READ_BYTES, timeout: 120000, signal: signal || undefined })
      const pcm = Buffer.alloc(expected)
      stdout.copy(pcm, 0, 0, expected)
      output.audio = { start_seconds: start, audio_url: `data:audio/wav;base64,${wavFromPcm(pcm).toString('base64')}` }
    }
    return output
  } catch (error) {
    if (signal?.aborted) throw error
    return 'The requested video segment could not be decoded. Try a shorter interval or smaller frames.'
  }
}
