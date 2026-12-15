/**
 * 会话物理布局推导（session-persistence-jsonl 后端）。
 *
 * 布局：
 *   projectDir(root, cwd)      = root / projectKey(cwd)
 *   sessionDir(root, cwd, id)  = projectDir / encodeSegment(id)
 *   日志文件名                 = session.vN.jsonl[.zstd]（当前代 v4；v0 = session.jsonl）
 *
 * projectKey 规则（与官方构建产物一致）：
 *   分隔符 `/ \ :` → `-`（连续分隔符折叠为一个）
 *   [A-Za-z0-9._-] 原样保留，其余字符 → `~XXXX`（charCode 四位大写十六进制）
 *   去掉前导 `-`，截断 251，整体用 `--` 包裹
 *
 * 推导结果一律要过「目录存在 + 目录内确有规范日志 + 日志 header.id 归属正确」三层守卫，
 * 任何一层不满足都返回 null，调用方必须安全降级（拒绝迁移），绝不猜路径硬搬。
 */

import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { readLogHeader } from './zstd-frame.js'

/** 规范 generation 日志：session.vN.jsonl[.zstd]；v0 代没有 `.vN.` 分量。 */
const GENERATION_LOG_RE = /^session(\.v\d+)?\.jsonl(\.zst(d)?)?$/

function isSafeChar(ch) {
  return ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
}

export function projectKeyFor(cwd) {
  const s = String(cwd)
  if (s.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (isSafeChar(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return '--' + ((readable.replace(/^-+/, '') || 'root').slice(0, 251)) + '--'
}

export function encodeSegmentFor(raw) {
  const s = String(raw)
  if (s.length === 0) throw new Error('cannot encode an empty path segment')
  if (s === '.') return '~002E'
  if (s === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    out += isSafeChar(ch) ? ch : '~' + s.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** 后端实例字段上的 root；拿不到就整体降级（绝不扫描磁盘反推 root）。 */
export function resolveSessionRoot(sp) {
  const root = sp && typeof sp === 'object' ? sp.root : undefined
  return typeof root === 'string' && root.length > 0 ? root : null
}

export function projectDirFor(root, cwd) {
  return cwd === undefined || cwd === null || cwd === '' ? join(root, '_no-cwd') : join(root, projectKeyFor(cwd))
}

export function deriveSessionDir(root, cwd, id) {
  return join(projectDirFor(root, cwd), encodeSegmentFor(id))
}

export function generationVersionOf(name) {
  return Number((String(name).match(/^session\.v(\d+)\./) || [])[1] || 0)
}

/**
 * 定位一个已落盘会话的全部物理坐标。
 * 返回 { root, projectDir, sessionDir, logPath, generationFiles, generationVersion } 或 null。
 */
export async function locateSessionArtifacts(sp, header) {
  const root = resolveSessionRoot(sp)
  if (!root || !header || header.id == null) return null
  const sid = String(header.id)
  let segment
  try { segment = encodeSegmentFor(sid) } catch { return null }

  let sessionDir = null
  try { sessionDir = deriveSessionDir(root, header.cwd, sid) } catch { sessionDir = null }

  const candidates = []
  if (sessionDir) candidates.push(sessionDir)
  // 推导路径不存在时退化为全盘扫描（只找同名目录，仍然要过 id 归属校验）。
  let projects = []
  try { projects = await readdir(root, { withFileTypes: true }) } catch { projects = [] }
  for (const ent of projects) {
    if (!ent.isDirectory()) continue
    candidates.push(join(root, ent.name, segment))
  }

  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (basename(candidate) !== segment) continue
    let entries
    try {
      const st = await stat(candidate)
      if (!st.isDirectory()) continue
      entries = await readdir(candidate)
    } catch { continue }
    const generationFiles = entries.filter((name) => GENERATION_LOG_RE.test(name))
    if (generationFiles.length === 0) continue
    generationFiles.sort((a, b) => generationVersionOf(b) - generationVersionOf(a))
    const logPath = join(candidate, generationFiles[0])
    let onDisk
    try { onDisk = await readLogHeader(logPath) } catch { continue }
    if (String(onDisk.header.id) !== sid) continue // id 归属校验（含子串碰撞拒绝）
    return {
      root,
      projectDir: join(candidate, '..'),
      sessionDir: candidate,
      logPath,
      generationFiles,
      generationVersion: generationVersionOf(generationFiles[0]),
    }
  }
  return null
}
