/**
 * 工作区迁移引擎。
 *
 * 一次迁移包含 5 步，每一步都可回滚：
 *   1. 预检：目标路径可用、源目录存在、列出受影响会话与子工作区
 *   2. 写所有权探测：任何被 DSH 打开（写权限被占用）的会话都拒绝，避免写坏日志
 *   3. 复制工作区目录（复制迁移，原目录保留，等用户确认后再删）
 *   4. 搬运会话目录：先整目录移出 sessions 根（避免同 id 跨目录 duplicate），
 *      再把改写过 frame0 cwd 的副本落到新 projectKey 目录
 *   5. 刷新注册表：replaceHeaderIndex + 逐个 mutate 改 path + rebuildEntities（免重启）
 *
 * 全程不做「整包重压缩」——只改写 frame0，其余帧逐字节保留。
 */

import { constants as fsConstants } from 'node:fs'
import {
  copyFile, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { readHeaderFrame, rewriteFrame0CwdInMemory } from './zstd-frame.js'
import { encodeSegmentFor, locateSessionArtifacts, projectKeyFor } from './session-paths.js'

const WINDOWS = process.platform === 'win32'

/* ------------------------------------------------------------------ 基础工具 */

export function norm(p) {
  return WINDOWS ? String(p).toLowerCase() : String(p)
}

export function stripTrailingSep(p) {
  const s = String(p)
  return s.length > 1 && (s.endsWith('\\') || s.endsWith('/')) ? s.slice(0, -1) : s
}

/** p 是否等于 root 或位于 root 之下（大小写不敏感，Windows 语义）。 */
export function isUnder(p, root) {
  if (typeof p !== 'string' || p.length === 0) return false
  const a = norm(stripTrailingSep(p))
  const b = norm(stripTrailingSep(root))
  return a === b || a.startsWith(b + sep) || a.startsWith(b + '/')
}

export function mapUnder(p, from, to) {
  return isUnder(p, from) ? stripTrailingSep(to) + String(p).slice(stripTrailingSep(from).length) : p
}

export function errorWithStatus(message, status = 409, code = 'WM_ERROR') {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

/* ------------------------------------------------------------------ 会话读取 */

function asHeader(value) {
  if (!value || typeof value !== 'object') return null
  const candidate = value.header && typeof value.header === 'object' ? value.header : value
  return candidate.id == null ? null : candidate
}

/** 归一化 sessionPersistence.list() 的返回值（兼容 legacy 头与 handle 时代快照）。 */
export function normalizeEntries(values) {
  if (!Array.isArray(values)) return []
  const out = []
  for (const value of values) {
    const header = asHeader(value)
    if (!header) continue
    out.push({ id: String(header.id), header })
  }
  return out
}

export async function listEntries(sp) {
  if (!sp || typeof sp.list !== 'function') throw errorWithStatus('sessionPersistence.list 不可用', 500, 'WM_NO_PERSISTENCE')
  return normalizeEntries(await sp.list())
}

/**
 * 官方写所有权探测：能 open(id,'write') 就说明当前没有活跃写者。
 * 返回 null（空闲）或会话 id（占用）；其它异常一律上抛（无法确认 = 不允许动）。
 */
export async function probeWriter(sp, sid) {
  if (typeof sp.open !== 'function') throw errorWithStatus('sessionPersistence.open 不可用，无法确认会话写状态', 409, 'WM_NO_OPEN')
  let handle = null
  try {
    handle = await sp.open(sid, 'write')
  } catch (e) {
    const text = `${(e && e.name) || ''} ${(e && e.message) || e}`
    if (/already owned|正被 DSH 打开/i.test(text)) return sid
    throw errorWithStatus(`无法确认会话 ${sid} 是否正被写入：${String((e && e.message) || e)}`, 409, 'WM_WRITER_UNKNOWN')
  }
  try { if (handle && typeof handle.close === 'function') await handle.close() } catch { /* 幂等兜底 */ }
  return null
}

/* ------------------------------------------------------------------ 目录复制 */

async function estimateTree(src, cap = 200000) {
  let files = 0
  let bytes = 0
  let truncated = false
  const stack = [src]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (files >= cap) { truncated = true; break }
      const full = join(dir, ent.name)
      if (ent.isDirectory()) { stack.push(full); continue }
      if (ent.isSymbolicLink()) { files++; continue }
      try { const st = await stat(full); files++; bytes += st.size } catch { /* 读不到就跳过统计 */ }
    }
    if (truncated) break
  }
  return { files, bytes, truncated }
}

/** 递归复制（保留符号链接为符号链接），带进度回调。 */
export async function copyTree(src, dest, onProgress) {
  await mkdir(dest, { recursive: true })
  const stack = [{ from: src, to: dest }]
  let filesCopied = 0
  let bytesCopied = 0
  const topLevel = [] // 我们在落点根目录里创建了哪些顶层条目（失败回滚时只删这些）
  while (stack.length > 0) {
    const { from, to } = stack.pop()
    let entries
    try { entries = await readdir(from, { withFileTypes: true }) } catch (e) {
      throw errorWithStatus(`读取源目录失败：${from}（${String((e && e.message) || e)}）`, 500, 'WM_COPY_READ')
    }
    await mkdir(to, { recursive: true })
    for (const ent of entries) {
      const fromPath = join(from, ent.name)
      const toPath = join(to, ent.name)
      if (from === src) topLevel.push(ent.name)
      if (ent.isDirectory()) { stack.push({ from: fromPath, to: toPath }); continue }
      if (ent.isSymbolicLink()) {
        const link = await readlink(fromPath)
        try { await symlink(link, toPath) } catch { /* 目标已存在等：忽略，由后续校验兜底 */ }
        filesCopied++
      } else {
        await copyFile(fromPath, toPath, fsConstants.COPYFILE_FICLONE)
        let size = 0
        try { size = (await stat(toPath)).size } catch { size = 0 }
        filesCopied++
        bytesCopied += size
      }
      if (onProgress && filesCopied % 50 === 0) onProgress({ filesCopied, bytesCopied })
    }
  }
  if (onProgress) onProgress({ filesCopied, bytesCopied })
  return { filesCopied, bytesCopied, topLevel }
}

/* ------------------------------------------------------------------ 预检 */

export function listWorkspaces(reg) {
  const out = []
  if (!reg || typeof reg.list !== 'function') return out
  for (const ent of reg.list()) {
    out.push({ id: ent.id, title: ent.title, path: ent.path, sessionCount: ent.sessionIds.length })
  }
  return out
}

/* ------------------------------------------------------------------ 落地文件夹名 */

const INVALID_FOLDER_NAME_RE = /[<>:"/\\|?*\u0000-\u001F]/
const RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** 落地文件夹名必须是单个合法目录名（不允许分隔符、相对段、保留设备名等）。 */
export function validateFolderName(raw) {
  const name = String(raw == null ? '' : raw).trim()
  if (name.length === 0) throw errorWithStatus('落地文件夹名不能为空', 400, 'WM_BAD_FOLDER_NAME')
  if (name === '.' || name === '..') throw errorWithStatus('落地文件夹名不能是 . 或 ..', 400, 'WM_BAD_FOLDER_NAME')
  if (INVALID_FOLDER_NAME_RE.test(name)) {
    throw errorWithStatus('落地文件夹名不能包含 \\ / : * ? " < > | 等字符', 400, 'WM_BAD_FOLDER_NAME')
  }
  if (/[. ]$/.test(name)) throw errorWithStatus('落地文件夹名不能以空格或点结尾', 400, 'WM_BAD_FOLDER_NAME')
  if (name.length > 255) throw errorWithStatus('落地文件夹名过长（超过 255 个字符）', 400, 'WM_BAD_FOLDER_NAME')
  if (RESERVED_DEVICE_RE.test(name)) throw errorWithStatus(`落地文件夹名不能使用系统保留名：${name}`, 400, 'WM_BAD_FOLDER_NAME')
  return name
}

/**
 * 预检：不改任何东西，返回迁移计划。
 *
 * 语义：目标目录只当「父目录」，工作区文件夹整体放进去——
 *   落点 destPath = targetPath / folderName（folderName 缺省取源目录名）
 * 因此「必须不存在或为空」的是落点，而不是目标目录本身。
 *
 * @returns {Promise<{sourcePath:string,targetPath:string,folderName:string,destPath:string,workspaces:Array,sessions:Array,estimate:object,warnings:string[]}>}
 */
export async function planMigration({ sp, reg, sourcePath, targetPath, folderName, allowNonEmptyTarget = false }) {
  if (!sourcePath || !targetPath) throw errorWithStatus('缺少源路径或目标路径', 400, 'WM_BAD_INPUT')
  const source = stripTrailingSep(resolve(sourcePath))
  const target = stripTrailingSep(resolve(targetPath))
  const name = validateFolderName(
    folderName === undefined || folderName === null || String(folderName).trim() === ''
      ? basename(source)
      : folderName,
  )
  const dest = stripTrailingSep(join(target, name))

  if (norm(source) === norm(dest)) {
    throw errorWithStatus(
      `迁移后路径与源路径相同（目标目录里已经有一个同名文件夹）：${dest}。请换一个目标目录或落地文件夹名。`,
      400, 'WM_SAME_PATH',
    )
  }
  if (isUnder(target, source)) {
    throw errorWithStatus(
      `目标目录不能位于源工作区内部（会把工作区复制进自己）：${target}`,
      400, 'WM_TARGET_INSIDE',
    )
  }
  if (isUnder(dest, source)) {
    throw errorWithStatus(
      `落点位于源工作区内部（会把工作区复制进自己）：${dest}`,
      400, 'WM_DEST_INSIDE',
    )
  }
  if (isUnder(source, dest)) {
    throw errorWithStatus(
      `源工作区位于落点内部，请换一个目标目录：${dest}`,
      400, 'WM_SOURCE_INSIDE',
    )
  }

  let sourceStat
  try { sourceStat = await stat(source) } catch { throw errorWithStatus(`源工作区目录不存在：${source}`, 400, 'WM_SOURCE_MISSING') }
  if (!sourceStat.isDirectory()) throw errorWithStatus(`源工作区不是目录：${source}`, 400, 'WM_SOURCE_NOT_DIR')

  const warnings = []

  // 目标目录只当父目录：存在即可（可以非空），不存在就新建
  let targetExists = false
  try {
    const st = await stat(target)
    if (!st.isDirectory()) throw errorWithStatus(`目标目录已存在且不是目录：${target}`, 400, 'WM_TARGET_NOT_DIR')
    targetExists = true
  } catch (e) {
    if (e && e.code && String(e.code).startsWith('WM_')) throw e
    if (e && e.code !== 'ENOENT') throw errorWithStatus(`目标目录不可用：${String((e && e.message) || e)}`, 400, 'WM_TARGET_UNUSABLE')
  }
  if (!targetExists) warnings.push('目标目录不存在，将自动新建。')

  // 落点：必须不存在或为空目录
  let destExists = false
  let destEmpty = false
  try {
    const st = await stat(dest)
    if (!st.isDirectory()) throw errorWithStatus(`落点已存在且不是目录：${dest}`, 400, 'WM_DEST_NOT_DIR')
    destExists = true
    const entries = await readdir(dest)
    destEmpty = entries.length === 0
    if (!destEmpty && !allowNonEmptyTarget) {
      throw errorWithStatus(`落点目录已存在且非空：${dest}`, 400, 'WM_DEST_NOT_EMPTY')
    }
  } catch (e) {
    if (e && e.code && String(e.code).startsWith('WM_')) throw e
    if (e && e.code !== 'ENOENT') throw errorWithStatus(`落点路径不可用：${String((e && e.message) || e)}`, 400, 'WM_DEST_UNUSABLE')
  }
  if (destExists && destEmpty) warnings.push('落点目录已存在且为空，将直接写入。')

  const allWorkspaces = listWorkspaces(reg)
  const workspaces = []
  for (const ent of allWorkspaces) {
    if (isUnder(ent.path, source)) {
      workspaces.push({
        id: ent.id,
        title: ent.title,
        oldPath: stripTrailingSep(ent.path),
        newPath: mapUnder(ent.path, source, dest),
      })
    }
  }
  if (workspaces.length === 0) warnings.push('源路径下没有已注册的工作区，将只搬运会话与文件。')

  // 落点与其它已注册工作区的关系（只警告，不拦；唯一硬拦的是「落点正好等于另一个工作区的路径」）
  for (const ent of allWorkspaces) {
    if (isUnder(ent.path, source)) continue
    const otherPath = stripTrailingSep(ent.path)
    if (norm(otherPath) === norm(dest)) {
      throw errorWithStatus(`落点正好是另一个已注册工作区「${ent.title}」的路径：${dest}`, 400, 'WM_DEST_IS_WORKSPACE')
    }
    if (isUnder(dest, otherPath)) warnings.push(`落点位于已注册工作区「${ent.title}」内部，迁移后会被它当作子工作区。`)
    else if (isUnder(otherPath, dest)) warnings.push(`已注册工作区「${ent.title}」位于落点内部，迁移后会成为它的子工作区。`)
  }

  const entries = await listEntries(sp)
  const sessions = []
  for (const entry of entries) {
    const cwd = entry.header.cwd
    if (!isUnder(cwd, source)) continue
    const artifacts = await locateSessionArtifacts(sp, entry.header)
    sessions.push({
      id: entry.id,
      oldCwd: cwd,
      newCwd: mapUnder(cwd, source, dest),
      parentSession: entry.header.parentSession ?? null,
      locatable: Boolean(artifacts),
    })
  }
  const unlocatable = sessions.filter((s) => !s.locatable)
  if (unlocatable.length > 0) {
    warnings.push(`有 ${unlocatable.length} 个会话无法在磁盘上定位，迁移会被拒绝：${unlocatable.slice(0, 5).map((s) => s.id).join('、')}`)
  }

  const estimate = await estimateTree(source)
  if (estimate.truncated) warnings.push('源目录文件数量超过统计上限，体积为估算值。')

  return {
    sourcePath: source,
    targetPath: target,
    folderName: name,
    destPath: dest,
    targetExists,
    destExists,
    destEmpty,
    workspaces,
    sessions,
    estimate,
    warnings,
  }
}

/* ------------------------------------------------------------------ 投影缓存 */

export function projectionCacheDir(sp) {
  const root = sp && typeof sp.root === 'string' ? sp.root : null
  if (!root) return null
  return join(dirname(root), 'storages', 'session_projcache', 'sessions')
}

function mapStrings(node, mapFn) {
  if (Array.isArray(node)) return node.map((item) => mapStrings(item, mapFn))
  if (node !== null && typeof node === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(node)) out[k] = mapStrings(v, mapFn)
    return out
  }
  return typeof node === 'string' ? mapFn(node) : node
}

/**
 * 同步投影缓存里的旧路径。缓存记录用 identity.cwd 绑定会话生命周期，
 * 不改的话迁移后侧边栏会拿不到标题（缓存被判为不属于该会话而作废）。
 * snapshot 传入数组时，会把每个被改文件的原始内容记下来，供失败回滚还原。
 */
async function patchProjectionCache({ sp, sessionIds, sourcePath, targetPath, notes, snapshot }) {
  const dir = projectionCacheDir(sp)
  if (!dir) { notes.push('无法定位投影缓存目录，迁移后侧边栏标题可能需要重新打开会话才会出现。'); return 0 }
  let patched = 0
  for (const id of sessionIds) {
    const file = join(dir, `${id}.json`)
    let raw
    try { raw = await readFile(file, 'utf8') } catch (e) {
      if (e && e.code === 'ENOENT') continue
      continue
    }
    if (Array.isArray(snapshot)) snapshot.push({ file, raw })
    let doc
    try { doc = JSON.parse(raw) } catch (e) {
      // 派生数据，坏掉就直接删掉让宿主重建
      try { await rm(file, { force: true }) } catch { /* ignore */ }
      continue
    }
    let changed = 0
    const next = mapStrings(doc, (value) => {
      if (!isUnder(value, sourcePath)) return value
      changed++
      return mapUnder(value, sourcePath, targetPath)
    })
    if (changed === 0) continue
    try { await writeFile(file, JSON.stringify(next), 'utf8'); patched++ } catch { /* 缓存写失败不阻塞迁移 */ }
  }
  return patched
}

/** 把 patchProjectionCache 记下的原始内容写回去（失败回滚用）。 */
export async function restoreProjectionCache(snapshot) {
  for (const item of snapshot || []) {
    try { await writeFile(item.file, item.raw, 'utf8') } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ 会话搬运 */

export async function pathExists(p) {
  try { await stat(p); return true } catch { return false }
}

async function copyDirInto(from, to) {
  await mkdir(to, { recursive: true })
  const entries = await readdir(from, { withFileTypes: true })
  for (const ent of entries) {
    const fromPath = join(from, ent.name)
    const toPath = join(to, ent.name)
    if (ent.isDirectory()) { await copyDirInto(fromPath, toPath); continue }
    if (ent.isSymbolicLink()) {
      try { await symlink(await readlink(fromPath), toPath) } catch { /* ignore */ }
      continue
    }
    await copyFile(fromPath, toPath)
  }
  return entries.map((e) => e.name)
}

/**
 * 把一个会话目录搬到 newCwd 对应的 projectKey 目录，frame0 的 cwd 改写为 newCwd。
 * 顺序：暂存（改写+校验）→ 源目录移出 sessions 根 → 暂存目录落位；失败整体回滚。
 */
export async function relocateSession({ sp, header, artifacts, newCwd, stagingRoot, backupRoot }) {
  const sid = String(header.id)
  const stageDir = join(stagingRoot, `${encodeSegmentFor(sid)}-${process.pid}-${Date.now()}`)
  const backupDir = join(backupRoot, `${encodeSegmentFor(sid)}-${process.pid}-${Date.now()}`)
  const targetDir = join(artifacts.root, projectKeyFor(newCwd), encodeSegmentFor(sid))

  // 目标位置若已有同名会话目录，直接拒绝：绝不覆盖、也不删除别人的数据
  if (await pathExists(targetDir)) {
    throw errorWithStatus(`会话 ${sid} 的目标位置已存在同名目录，已停止迁移：${targetDir}`, 409, 'WM_TARGET_EXISTS')
  }

  await mkdir(stagingRoot, { recursive: true })
  await mkdir(backupRoot, { recursive: true })
  await copyDirInto(artifacts.sessionDir, stageDir)

  // 改写该目录内每一代日志的 frame0（官方读取取最高代，但旧代留着会带着旧 cwd）
  const staged = await readdir(stageDir)
  for (const name of staged) {
    if (!/^session(\.v\d+)?\.jsonl(\.zst(d)?)?$/.test(name)) continue
    const file = join(stageDir, name)
    const buf = await readFile(file)
    const rewritten = rewriteFrame0CwdInMemory(buf, newCwd)
    const { header: stagedHeader } = readHeaderFrame(rewritten)
    if (stagedHeader.cwd !== newCwd) throw errorWithStatus(`会话 ${sid} 改写校验失败：cwd 未生效`, 500, 'WM_REWRITE_VERIFY')
    await writeFile(file, rewritten)
  }

  // 源目录整体移出 sessions 根（对官方扫描彻底不可见，避免同 id 跨目录 duplicate）
  await rename(artifacts.sessionDir, backupDir)
  try {
    await mkdir(dirname(targetDir), { recursive: true })
    await rename(stageDir, targetDir)
  } catch (e) {
    // 落位失败：把源目录放回原位。落点若被别人占用就原样留着，不覆盖也不删除。
    try { await mkdir(dirname(artifacts.sessionDir), { recursive: true }) } catch { /* ignore */ }
    try { await rename(backupDir, artifacts.sessionDir) } catch { /* ignore */ }
    throw errorWithStatus(`会话 ${sid} 落位失败：${String((e && e.message) || e)}`, 500, 'WM_RELOCATE')
  }
  return { sid, targetDir, backupDir, oldDir: artifacts.sessionDir }
}

export async function rollbackSession(move) {
  try { await rm(move.targetDir, { recursive: true, force: true }) } catch { /* ignore */ }
  try { await mkdir(dirname(move.oldDir), { recursive: true }) } catch { /* ignore */ }
  try { await rename(move.backupDir, move.oldDir) } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ 残留清理 */

/** 暂存目录里只是「改写过的副本」，源会话数据仍在，可以放心清掉。 */
async function removeStageDir(workDir) {
  try { await rm(join(workDir, 'stage'), { recursive: true, force: true }) } catch { /* ignore */ }
}

/** 备份目录里没回滚回去的会话副本（进程被强杀时会留下），这些是唯一副本，绝不能删。 */
async function listBackupLeftovers(workDir) {
  try { return await readdir(join(workDir, 'backup')) } catch { return [] }
}

/**
 * 收尾清理：清暂存；备份目录在「会话已全部落位并校验通过」时可直接删（backupIsRedundant），
 * 否则若还有未回滚的会话副本（可能是唯一副本）就保留并留说明；最后尝试删掉变空的 work 目录。
 */
export async function cleanupWorkDirs(workDir, { notesPush, backupIsRedundant = false } = {}) {
  await removeStageDir(workDir)
  const backupRoot = join(workDir, 'backup')
  const leftovers = backupIsRedundant ? [] : await listBackupLeftovers(workDir)
  if (leftovers.length > 0) {
    if (notesPush) notesPush(`迁移工作目录里还有 ${leftovers.length} 个未回滚的会话副本，已保留未删：${backupRoot}`)
  } else {
    try { await rm(backupRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  try { await rmdir(workDir) } catch { /* 非空或不存在都无所谓 */ }
}

/**
 * 失败回滚后清掉落点里「本次复制进去」的顶层条目；
 * 落点若是我们新建的（迁移前不存在）且已变空，就一并删掉；目标目录同理（只删空目录）。
 * 续跑场景（落点里是上一轮复制的内容）不动，只留一条说明。
 */
async function cleanupDestCopies({
  destPath, copiedThisRun, copiedTopLevel, destExistedBefore, targetPath, targetExistedBefore, resumed, notesPush,
}) {
  if (!copiedThisRun) return
  if (resumed) {
    notesPush(`落点里已复制的文件未自动清理（续跑场景）：${destPath}`)
    return
  }
  for (const name of copiedTopLevel) {
    try { await rm(join(destPath, name), { recursive: true, force: true }) } catch { /* ignore */ }
  }
  if (!destExistedBefore) {
    try { await rmdir(destPath) } catch { /* 里面还有别的东西就留着 */ }
  }
  if (!targetExistedBefore && targetPath) {
    try { await rmdir(targetPath) } catch { /* 里面还有别的东西就留着 */ }
  }
}

/** 旧 projectKey 目录被搬空后顺手删掉（只在空时删，绝不递归）。 */
export async function pruneEmptyProjectDirs(dirs) {
  for (const dir of dirs) {
    try { await rmdir(dir) } catch { /* 非空 / 不存在都无所谓 */ }
  }
}

/* ------------------------------------------------------------------ 主流程 */

function nowIso() {
  return new Date().toISOString()
}

/**
 * 执行一次迁移。record 由调用方持久化（状态、进度、错误都写回 record）。
 * @param {object} params
 * @param {object} params.sp sessionPersistence
 * @param {object} params.reg workspaceRegistry
 * @param {object} params.record 迁移记录（会被就地更新）
 * @param {string} params.workDir 迁移工作目录（暂存/备份）
 * @param {(patch:object)=>Promise<void>} params.persist 持久化回调
 * @param {{queueIfBusy?:boolean}} [params.options]
 */
export async function runMigration({ sp, reg, record, workDir, persist, liveStore, options = {} }) {
  const sourcePath = record.sourcePath
  const targetPath = record.targetPath
  const notes = Array.isArray(record.notes) ? record.notes : []
  const notesPush = (text) => { if (!notes.includes(text)) notes.push(text) }

  const setProgress = async (patch) => {
    record.progress = { ...(record.progress || {}), ...patch }
    record.updatedAt = nowIso()
    await persist(record)
  }

  // 上一次若被强杀：暂存目录里只是改写过的副本，直接清；
  // 备份目录里可能是会话的唯一副本，绝不能删，只提示。
  await removeStageDir(workDir)
  const staleBackups = await listBackupLeftovers(workDir)
  if (staleBackups.length > 0) {
    notesPush(`检测到上次中断遗留的 ${staleBackups.length} 个会话备份副本（${join(workDir, 'backup')}），已保留未删。`)
  }

  // ---- 1. 预检（落点必须不存在或为空目录；续跑时允许落点已存在且由我们复制过）
  // 注意：非空落点由 planMigration 抛 WM_DEST_NOT_EMPTY 拒绝，这里不再重复判断。
  const plan = await planMigration({
    sp,
    reg,
    sourcePath,
    targetPath,
    folderName: record.folderName,
    allowNonEmptyTarget: Boolean(record.resume || record.copied),
  })
  const destPath = plan.destPath
  const destExistedBefore = plan.destExists
  const targetExistedBefore = plan.targetExists
  record.folderName = plan.folderName
  record.destPath = destPath
  for (const warning of plan.warnings) notesPush(warning)
  const affected = plan.sessions
  record.sessionIds = affected.map((s) => s.id)
  record.workspaces = plan.workspaces
  record.progress = { phase: 'probe', filesCopied: 0, bytesCopied: 0, sessionsTotal: affected.length, sessionsDone: 0 }
  record.status = 'running'
  record.error = null
  record.updatedAt = nowIso()
  await persist(record)

  // ---- 2. 写所有权探测（先全部探测，任何一个被占用就整体拒绝，不做半迁移）
  const busy = []
  for (const session of affected) {
    const owner = await probeWriter(sp, session.id)
    if (owner) busy.push(owner)
  }
  if (busy.length > 0) {
    const message = `有 ${busy.length} 个会话正被 DSH 打开（写权限被占用），无法安全迁移：${busy.slice(0, 5).join('、')}`
    if (options.queueIfBusy) {
      record.status = 'pending-restart'
      record.error = null
      notesPush('已排队：重启 DSH 后（先不要打开该工作区的会话）插件会自动完成迁移。')
      record.updatedAt = nowIso()
      await persist(record)
      return { queued: true, busy }
    }
    record.status = 'failed'
    record.error = message
    record.updatedAt = nowIso()
    await persist(record)
    throw errorWithStatus(message, 409, 'WM_SESSION_BUSY')
  }

  const locatable = []
  for (const session of affected) {
    const entry = (await listEntries(sp)).find((e) => e.id === session.id)
    const header = entry ? entry.header : null
    if (!header) throw errorWithStatus(`会话 ${session.id} 在迁移准备期间消失`, 409, 'WM_SESSION_VANISHED')
    const artifacts = await locateSessionArtifacts(sp, header)
    if (!artifacts) throw errorWithStatus(`无法定位会话 ${session.id} 的物理日志，已停止迁移`, 409, 'WM_LOCATE_FAILED')
    locatable.push({ session, header, artifacts })
  }
  const oldProjectDirs = [...new Set(locatable.map((item) => dirname(item.artifacts.sessionDir)))]

  // ---- 3. 复制工作区目录（源目录整体 → 落点）
  let copiedThisRun = false
  let copiedTopLevel = []
  if (!record.copied) {
    await setProgress({ phase: 'copy' })
    const result = await copyTree(sourcePath, destPath, (p) => { record.progress = { ...record.progress, ...p } })
    copiedThisRun = true
    copiedTopLevel = result.topLevel || []
    record.copied = true
    record.copiedStats = { filesCopied: result.filesCopied, bytesCopied: result.bytesCopied }
    await setProgress({ phase: 'copy-done', filesCopied: result.filesCopied, bytesCopied: result.bytesCopied })
  }

  const destCanonical = await realpath(destPath)
  const canonicalMap = new Map()
  for (const item of locatable) {
    const newCwd = mapUnder(item.session.oldCwd, sourcePath, destPath)
    let canonical = newCwd
    try { canonical = await realpath(newCwd) } catch { canonical = newCwd }
    canonicalMap.set(item.session.id, canonical)
  }

  // ---- 4. 搬运会话
  const stagingRoot = join(workDir, 'stage')
  const backupRoot = join(workDir, 'backup')
  const moves = []
  try {
    await setProgress({ phase: 'sessions', sessionsDone: 0 })
    for (const item of locatable) {
      const newCwd = canonicalMap.get(item.session.id)
      const move = await relocateSession({
        sp,
        header: item.header,
        artifacts: item.artifacts,
        newCwd,
        stagingRoot,
        backupRoot,
      })
      moves.push(move)
      // 尽力同步宿主内存态，避免后续追加写回旧路径
      try {
        const state = sp.states && sp.states.get && sp.states.get(item.session.id)
        if (state && state.meta) state.meta = { ...state.meta, cwd: newCwd }
      } catch { /* best-effort */ }
      try {
        const live = liveStore && typeof liveStore.get === 'function' ? liveStore.get(item.session.id) : null
        if (live) {
          if ('header' in live) live.header = { ...live.header, cwd: newCwd }
          if ('cwd' in live) live.cwd = newCwd
          if ('meta' in live) live.meta = { ...live.meta, cwd: newCwd }
        }
      } catch { /* best-effort */ }
      await setProgress({ phase: 'sessions', sessionsDone: moves.length })
    }
  } catch (error) {
    for (const move of moves.reverse()) await rollbackSession(move)
    // 会话已全部回滚：清掉落点里本次复制的文件 + 迁移工作目录，不留半成品
    await cleanupDestCopies({
      destPath, copiedThisRun, copiedTopLevel, destExistedBefore,
      targetPath, targetExistedBefore, resumed: Boolean(record.resume), notesPush,
    })
    await cleanupWorkDirs(workDir, { notesPush })
    record.status = 'failed'
    record.error = String((error && error.message) || error)
    record.notes = notes
    record.updatedAt = nowIso()
    await persist(record)
    throw error
  }

  // ---- 5. 投影缓存 + 注册表
  const projcacheSnapshot = []
  try {
    await setProgress({ phase: 'registry' })
    const patched = await patchProjectionCache({
      sp,
      sessionIds: affected.map((s) => s.id),
      sourcePath,
      targetPath: destCanonical,
      notes: notesPush,
      snapshot: projcacheSnapshot,
    })
    if (patched > 0) notesPush(`已同步 ${patched} 份会话投影缓存的路径。`)

    const headers = (await listEntries(sp)).map((e) => e.header)
    if (typeof reg.replaceHeaderIndex === 'function') await reg.replaceHeaderIndex(headers)

    const applied = []
    for (const ws of plan.workspaces) {
      const ent = reg.get(ws.id)
      if (!ent) continue
      let newPath = ws.newPath
      try { newPath = await realpath(newPath) } catch { /* 保持推导值 */ }
      if (typeof ent.mutate === 'function') {
        await ent.mutate((current) => ({ ...current, path: newPath }))
      } else {
        throw errorWithStatus('workspaceRegistry 实体不支持 mutate，无法更新工作区路径', 500, 'WM_NO_MUTATE')
      }
      applied.push({ id: ws.id, path: newPath })
    }
    if (typeof reg.rebuildEntities === 'function') reg.rebuildEntities()

    // ---- 6. 校验
    for (const item of applied) {
      const ent = reg.get(item.id)
      if (!ent || norm(stripTrailingSep(ent.path)) !== norm(stripTrailingSep(item.path))) {
        throw errorWithStatus(`工作区 ${item.id} 路径更新校验失败`, 500, 'WM_REGISTRY_VERIFY')
      }
    }
    const after = await listEntries(sp)
    for (const session of affected) {
      const entry = after.find((e) => e.id === session.id)
      const expected = canonicalMap.get(session.id)
      if (!entry) throw errorWithStatus(`迁移后校验失败：会话 ${session.id} 不再可见`, 500, 'WM_VERIFY')
      if (norm(stripTrailingSep(entry.header.cwd)) !== norm(stripTrailingSep(expected))) {
        throw errorWithStatus(`迁移后校验失败：会话 ${session.id} 的 cwd 未更新`, 500, 'WM_VERIFY')
      }
    }
  } catch (error) {
    // 注册表阶段失败：会话已经搬完，回滚会话并让宿主重新索引
    for (const move of moves.reverse()) await rollbackSession(move)
    try {
      const headers = (await listEntries(sp)).map((e) => e.header)
      if (typeof reg.replaceHeaderIndex === 'function') await reg.replaceHeaderIndex(headers)
      if (typeof reg.rebuildEntities === 'function') reg.rebuildEntities()
    } catch { /* ignore */ }
    // 投影缓存也还原成迁移前的内容，避免会话回到原位但缓存还指着落点
    await restoreProjectionCache(projcacheSnapshot)
    // 同样清掉落点里本次复制的文件 + 迁移工作目录
    await cleanupDestCopies({
      destPath, copiedThisRun, copiedTopLevel, destExistedBefore,
      targetPath, targetExistedBefore, resumed: Boolean(record.resume), notesPush,
    })
    await cleanupWorkDirs(workDir, { notesPush })
    record.status = 'failed'
    record.error = String((error && error.message) || error)
    record.notes = notes
    record.updatedAt = nowIso()
    await persist(record)
    throw error
  }

  // 成功后清掉暂存与备份目录（会话已全部落位并校验通过，备份里只是旧副本），并删掉被搬空的旧 projectKey 目录
  await cleanupWorkDirs(workDir, { notesPush, backupIsRedundant: true })
  await pruneEmptyProjectDirs(oldProjectDirs)

  record.status = 'done'
  record.error = null
  record.notes = notes
  record.finishedAt = nowIso()
  record.updatedAt = nowIso()
  await persist(record)
  return { ok: true, sessions: affected.length, workspaces: plan.workspaces.length }
}

/**
 * 删除原工作区目录（只在迁移成功后允许）。
 * 删除前复核：落点存在、且没有任何会话头还指向源路径。
 */
export async function deleteSource({ sp, record }) {
  if (record.status !== 'done') throw errorWithStatus('只有迁移成功的记录才能删除原工作区', 409, 'WM_NOT_DONE')
  const sourcePath = record.sourcePath
  // 落点优先（新版语义）；老记录没有 destPath 时退回 targetPath
  const destPath = record.destPath || record.targetPath
  try {
    const st = await stat(destPath)
    if (!st.isDirectory()) throw errorWithStatus('迁移后的工作区目录不存在，已中止删除', 409, 'WM_TARGET_MISSING')
  } catch (e) {
    if (e && e.code === 'WM_TARGET_MISSING') throw e
    throw errorWithStatus(`迁移后的工作区目录不可用，已中止删除：${String((e && e.message) || e)}`, 409, 'WM_TARGET_MISSING')
  }
  const entries = await listEntries(sp)
  const stragglers = entries.filter((e) => isUnder(e.header.cwd, sourcePath)).map((e) => e.id)
  if (stragglers.length > 0) {
    throw errorWithStatus(`仍有 ${stragglers.length} 个会话指向原路径，已中止删除：${stragglers.slice(0, 5).join('、')}`, 409, 'WM_SOURCE_IN_USE')
  }
  // 兜底：源目录不能包含落点（否则删源会连迁移结果一起删掉）
  if (isUnder(destPath, sourcePath)) {
    throw errorWithStatus('落点位于源工作区内部，删除源目录会连迁移结果一起删掉，已中止', 409, 'WM_DEST_INSIDE')
  }
  await rm(sourcePath, { recursive: true, force: true })
  record.status = 'source-deleted'
  record.sourceDeletedAt = nowIso()
  record.updatedAt = nowIso()
  return { ok: true }
}
