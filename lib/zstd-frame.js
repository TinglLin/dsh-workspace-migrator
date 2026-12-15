/**
 * zstd 帧工具（会话日志容器）。
 *
 * DSH 把一个会话存成「多个独立 zstd 帧拼接」的容器：
 *   - 第 1 帧必须恰好是一行 session header（官方 assertZstdHeaderFrame）
 *   - 之后每一帧都必须结束在完整 JSONL 记录边界上（assertCompleteFramesEndOnRecord）
 * 迁移工作区时只允许改写第 1 帧里的 `cwd`，其余帧必须逐字节保持不变。
 *
 * 这里只做结构扫描与「只重写 frame0」两件事，任何结构异常都抛错而不是猜测。
 */

import zlib from 'node:zlib'
import { readFile } from 'node:fs/promises'

/** zstd magic 0xFD2FB528，按小端 uint32 读出来是 4247762216。 */
export const ZSTD_MAGIC = 0xfd2fb528

const CHECKSUM_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }

/**
 * 只解析帧结构、不解压，定位每一个完整帧的字节区间。
 * 末尾不完整的帧通过 tornStart 如实报告，绝不靠 magic 出现位置猜测。
 *
 * @param {Buffer} buf
 * @param {number} [maxFrames]
 * @returns {{frames: Array<{start:number,end:number}>, tornStart?: number}}
 */
export function scanZstdFrames(buf, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buf.length) {
    const start = offset
    if (buf.length - offset < 4) return { frames, tornStart: start }
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`会话日志格式异常（字节 ${offset} 的 zstd magic 无效）`)
    }
    offset += 4
    if (offset === buf.length) return { frames, tornStart: start }

    const descriptor = buf.readUInt8(offset++)
    if ((descriptor & 0x18) !== 0) throw new Error(`会话日志格式异常（字节 ${offset - 1} 使用保留帧头位）`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buf.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buf.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buf.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`会话日志格式异常（字节 ${offset - 3} 使用保留块类型）`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buf.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (bufferNeeds(offset, 4, buf)) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

function bufferNeeds(offset, need, buf) {
  return buf.length - offset < need
}

/**
 * 读出第 1 帧（header 行）并解析。
 * @param {Buffer} buf
 * @returns {{header: object, frameEnd: number, frameCount: number}}
 */
export function readHeaderFrame(buf) {
  const scan = scanZstdFrames(buf, 1)
  const frame = scan.frames[0]
  if (!frame) throw new Error('会话日志格式异常（没有完整的 zstd 帧）')
  const text = zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8')
  const nl = text.indexOf('\n')
  const line = nl >= 0 ? text.slice(0, nl) : text
  if (nl !== text.length - 1) {
    throw new Error('会话日志格式异常（第 1 帧不是单独一行 header）')
  }
  const header = JSON.parse(line)
  if (header.type !== 'session') {
    throw new Error(`会话日志格式异常（第 1 帧不是 session header，实际 type=${header.type}）`)
  }
  return { header, frameEnd: frame.end, frameCount: scanZstdFrames(buf).frames.length }
}

/**
 * 内存版：把 frame0 的 cwd 改成 newCwd，其余字节原样保留。
 * 自检：帧数不变、frame0 之后的字节逐位相等，否则抛错（绝不写出可疑文件）。
 *
 * @param {Buffer} buf
 * @param {string} newCwd
 * @returns {Buffer}
 */
export function rewriteFrame0CwdInMemory(buf, newCwd) {
  const before = scanZstdFrames(buf)
  if (before.frames.length === 0) throw new Error('会话日志格式异常（没有完整的 zstd 帧）')
  if (before.tornStart !== undefined) throw new Error('会话日志格式异常（末尾存在不完整的帧）')
  const first = before.frames[0]
  const text = zlib.zstdDecompressSync(buf.subarray(first.start, first.end)).toString('utf8')
  const nl = text.indexOf('\n')
  if (nl !== text.length - 1) throw new Error('会话日志格式异常（第 1 帧不是单独一行 header）')
  const header = JSON.parse(text.slice(0, nl))
  if (header.type !== 'session') throw new Error(`会话日志格式异常（第 1 帧不是 session header，实际 type=${header.type}）`)
  if (header.cwd === newCwd) return Buffer.from(buf)

  const nextHeader = { ...header, cwd: newCwd }
  const frame0 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(nextHeader) + '\n', 'utf8'), CHECKSUM_OPTS)
  const out = Buffer.concat([frame0, buf.subarray(first.end)])

  const after = scanZstdFrames(out)
  if (after.frames.length !== before.frames.length) throw new Error('改写后校验失败：帧数发生变化')
  if (!buf.subarray(first.end).equals(out.subarray(after.frames[0].end))) {
    throw new Error('改写后校验失败：frame0 之外的字节发生变化')
  }
  return out
}

/**
 * 读一个日志文件并返回 header（用于定位与校验）。
 * @param {string} filePath
 * @returns {Promise<{header: object, frameCount: number}>}
 */
export async function readLogHeader(filePath) {
  const buf = await readFile(filePath)
  const { header, frameCount } = readHeaderFrame(buf)
  return { header, frameCount }
}
