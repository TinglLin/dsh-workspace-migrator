/**
 * 会话级迁移引擎：把「某一个会话」移动到「某一个已注册工作区」。
 *
 * 与工作区迁移（lib/migrate.js）严格分开：
 *   - 不复制、不移动任何工作区文件；只动被选中会话自己的会话目录；
 *   - 改写该会话每一代日志的 frame0 cwd（其余帧逐字节不变）；
 *   - 同步该会话的投影缓存中与 cwd 绑定的字段（identity.cwd / workingDirectory / forgeWorktree.cwd）；
 *   - 工作区注册表里先从原工作区 detach，再 attach 到目标工作区（先 detach 可避免崩溃时出现「一会话归两个工作区」）；
 *   - 任何一步失败都回滚：文件回原位、缓存还原、注册表归属还原。
 *
 * 只移动选中的这一个会话：不移动它的子会话、父会话或同工作区其他会话。
 * 预检（planSessionMove）只读，不写任何东西。
 */

import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  cleanupWorkDirs, errorWithStatus, listEntries, listWorkspaces, norm, pathExists,
  probeWriter, projectionCacheDir, pruneEmptyProjectDirs, relocateSession,
  restoreProjectionCache, rollbackSession, stripTrailingSep,
} from './migrate.js'
import { encodeSegmentFor, locateSessionArtifacts, projectKeyFor } from './session-paths.js'

function nowIso() {
  return new Date().toISOString()
}

function workspaceById(reg, id) {
  if (!reg || id === undefined || id === null) return null
  if (typeof reg.get === 'function') {
    const ent = reg.get(id)
    if (ent) return ent
  }
  if (typeof reg.list === 'function') {
    const list = reg.list()
    if (Array.isArray(list)) return list.find((w) => String(w.id) === String(id)) || null
  }
  return null
}

function workspaceInfo(w) {
  if (!w) return null
  return { id: String(w.id), title: w.title, path: stripTrailingSep(String(w.path)) }
}

function memberIdsOf(ent) {
  return ent && ent.sessionIds ? Array.from(ent.sessionIds).map(String) : []
}

async function readCacheTitle(sp, sid) {
  const dir = projectionCacheDir(sp)
  if (!dir) return null
  try {
    const raw = await readFile(join(dir, `${sid}.json`), 'utf8')
    const doc = JSON.parse(raw)
    const rec = doc && doc.record ? doc.record : doc
    const rows = rec && rec.rows ? rec.rows : {}
    const candidates = [
      rows.title && rows.title.val,
      rows.titleSnapshot && rows.titleSnapshot.val && rows.titleSnapshot.val.title,
    ]
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  } catch { /* 没有缓存或缓存损坏只影响展示，不阻塞列表 */ }
  return null
}

/**
 * 列出所有已落盘会话的摘要，供面板选择。只读。
 * 标题来自投影缓存（没有时返回 null），工作区归属按 header.cwd 与工作区 path 精确匹配。
 */
export async function listSessionSummaries({ sp, reg }) {
  const entries = await listEntries(sp)
  const workspaces = listWorkspaces(reg)
  const archived = new Set(((reg && reg.archivedSessionIds) || []).map(String))
  const out = []
  for (const entry of entries) {
    const rawCwd = entry.header && typeof entry.header.cwd === 'string' ? entry.header.cwd : null
    const cwd = rawCwd ? stripTrailingSep(rawCwd) : null
    let owner = null
    if (cwd) {
      const key = norm(cwd)
      for (const w of workspaces) {
        if (norm(stripTrailingSep(w.path)) === key) { owner = w; break }
      }
    }
    // cwd 已指向某工作区但注册表里没有它的归属（上次迁移中断在 detach 与 attach 之间）→ 需要修复归属。
    const needsRepair = Boolean(owner && !memberIdsOf(workspaceById(reg, owner.id)).includes(entry.id))
    const createdAt = entry.header && entry.header.createdAt !== undefined ? entry.header.createdAt : null
    out.push({
      id: entry.id,
      title: await readCacheTitle(sp, entry.id),
      cwd,
      workspaceId: owner ? String(owner.id) : null,
      workspaceTitle: owner ? owner.title : null,
      needsRepair,
      createdAt,
      parentSession: entry.header && entry.header.parentSession != null ? String(entry.header.parentSession) : null,
      archived: archived.has(entry.id),
    })
  }
  out.sort((a, b) => {
    const at = Number(a.createdAt) || 0
    const bt = Number(b.createdAt) || 0
    if (bt !== at) return bt - at
    return String(a.id).localeCompare(String(b.id))
  })
  return out
}

/**
 * 只读预检：不改任何文件、缓存或注册表。
 * @returns 计划对象；输入非法或对象不存在时抛出带 status/code 的错误。
 */
export async function planSessionMove({ sp, reg, sessionId, targetWorkspaceId }) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw errorWithStatus('缺少 sessionId', 400, 'WM_BAD_INPUT')
  }
  if (typeof targetWorkspaceId !== 'string' || targetWorkspaceId.trim() === '') {
    throw errorWithStatus('缺少 targetWorkspaceId', 400, 'WM_BAD_INPUT')
  }
  const sid = sessionId.trim()
  const targetId = targetWorkspaceId.trim()
  const entries = await listEntries(sp)
  const entry = entries.find((e) => e.id === sid)
  if (!entry) throw errorWithStatus(`会话不存在：${sid}`, 404, 'WM_SESSION_NOT_FOUND')
  const target = workspaceById(reg, targetId)
  if (!target) throw errorWithStatus(`目标工作区不存在：${targetId}`, 404, 'WM_WORKSPACE_NOT_FOUND')
  const targetPath = stripTrailingSep(String(target.path))
  let targetStat
  try { targetStat = await stat(targetPath) } catch {
    throw errorWithStatus(`目标工作区目录不存在：${targetPath}`, 409, 'WM_TARGET_MISSING')
  }
  if (!targetStat.isDirectory()) {
    throw errorWithStatus(`目标工作区路径不是目录：${targetPath}`, 409, 'WM_TARGET_MISSING')
  }

  const oldCwd = entry.header && typeof entry.header.cwd === 'string' ? stripTrailingSep(entry.header.cwd) : null
  const newCwd = targetPath
  const samePath = oldCwd !== null && norm(oldCwd) === norm(newCwd)
  const allWorkspaces = listWorkspaces(reg)
  const oldWs = oldCwd
    ? allWorkspaces.find((w) => norm(stripTrailingSep(w.path)) === norm(oldCwd)) || null
    : null

  const warnings = []
  let alreadyAtTarget = samePath
  let needsRepair = false
  if (alreadyAtTarget) {
    needsRepair = !memberIdsOf(target).includes(sid)
    if (needsRepair) warnings.push('会话已指向目标工作区路径，但注册表归属缺失（可能是上次迁移中断）；继续执行只修复归属关系。')
    else warnings.push('会话已经属于目标工作区，无需迁移。')
  }

  let artifacts = null
  try { artifacts = await locateSessionArtifacts(sp, entry.header) } catch { artifacts = null }
  if (!artifacts) warnings.push('无法在磁盘上定位该会话的物理日志，迁移会被拒绝。')

  let targetDir = null
  try {
    targetDir = artifacts ? join(artifacts.root, projectKeyFor(newCwd), encodeSegmentFor(sid)) : null
  } catch { targetDir = null }
  const targetDirExists = Boolean(targetDir && !alreadyAtTarget && await pathExists(targetDir))
  if (targetDirExists) warnings.push(`目标工作区下已存在同名会话目录，迁移会被拒绝：${targetDir}`)

  const children = entries.filter((e) => e.header && String(e.header.parentSession ?? '') === sid).length
  if (children > 0) warnings.push(`该会话有 ${children} 个直接子会话；本次只移动它本身，子会话保持原位。`)

  const archived = ((reg && reg.archivedSessionIds) || []).some((id) => String(id) === sid)
  if (archived) warnings.push('该会话处于已归档状态；迁移不会改变归档状态。')

  let bytes = 0
  let generations = 0
  if (artifacts) {
    for (const name of artifacts.generationFiles || []) {
      try { bytes += (await stat(join(artifacts.sessionDir, name))).size; generations++ } catch { /* 忽略统计失败 */ }
    }
  }

  return {
    sessionId: sid,
    title: await readCacheTitle(sp, sid),
    oldCwd,
    newCwd,
    oldWorkspace: workspaceInfo(oldWs),
    targetWorkspace: workspaceInfo(target),
    alreadyAtTarget,
    needsRepair,
    locatable: Boolean(artifacts),
    sessionDir: artifacts ? artifacts.sessionDir : null,
    targetDir,
    targetDirExists,
    generations,
    bytes,
    childSessionCount: children,
    archived,
    warnings,
  }
}

function applyPlanToRecord(record, plan, notesPush) {
  record.sessionTitle = plan.title || record.sessionTitle || null
  record.oldCwd = plan.oldCwd
  record.newCwd = plan.newCwd
  record.oldWorkspaceId = plan.oldWorkspace ? plan.oldWorkspace.id : null
  record.oldWorkspaceTitle = plan.oldWorkspace ? plan.oldWorkspace.title : null
  record.targetWorkspaceId = plan.targetWorkspace.id
  record.targetWorkspaceTitle = plan.targetWorkspace.title
  record.alreadyAtTarget = Boolean(plan.alreadyAtTarget)
  record.needsRepair = Boolean(plan.needsRepair)
  for (const warning of plan.warnings || []) notesPush(warning)
}

/* ------------------------------------------------------------------ 投影缓存 */

/**
 * 只同步与 cwd 绑定的投影字段：
 *   - identity.cwd：宿主用它判断缓存是否仍属于该会话（不改会丢标题/被当作不相关缓存）
 *   - rows.workingDirectory.val：会话恢复后的工作目录
 *   - rows.forgeWorktree.val.cwd：工作树投影记录的根目录（存在时才改）
 * 对话内容派生的行（titleInput、turnOutline、agentTeam 等）里的旧路径属于历史记录，保持原样。
 */
async function patchSessionProjectionCache({ sp, sessionId, newCwd, notesPush, snapshot }) {
  const dir = projectionCacheDir(sp)
  if (!dir) {
    notesPush('无法定位投影缓存目录，迁移后侧边栏标题可能需要重新打开会话才会出现。')
    return 0
  }
  const file = join(dir, `${sessionId}.json`)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      notesPush('没有找到该会话的投影缓存，宿主会在下次打开会话时重建。')
      return 0
    }
    throw errorWithStatus(`读取会话投影缓存失败：${String((e && e.message) || e)}`, 500, 'WM_CACHE_READ')
  }
  if (Array.isArray(snapshot)) snapshot.push({ file, raw })
  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    // 派生数据，坏掉就删掉让宿主重建；失败回滚时 snapshot 会把原内容写回。
    try { await rm(file, { force: true }) } catch { /* ignore */ }
    notesPush('会话投影缓存无法解析，已删除让宿主重建。')
    return 0
  }
  const rec = doc && typeof doc === 'object'
    ? (doc.record && typeof doc.record === 'object' ? doc.record : null)
    : null
  if (!rec) return 0
  let changed = 0
  if (rec.identity && typeof rec.identity === 'object'
    && typeof rec.identity.cwd === 'string' && rec.identity.cwd !== newCwd) {
    rec.identity.cwd = newCwd
    changed++
  }
  const rows = rec.rows && typeof rec.rows === 'object' ? rec.rows : null
  if (rows) {
    if (rows.workingDirectory && typeof rows.workingDirectory === 'object'
      && typeof rows.workingDirectory.val === 'string' && rows.workingDirectory.val !== newCwd) {
      rows.workingDirectory.val = newCwd
      changed++
    }
    const forge = rows.forgeWorktree && rows.forgeWorktree.val
    if (forge && typeof forge === 'object'
      && typeof forge.cwd === 'string' && forge.cwd !== newCwd) {
      forge.cwd = newCwd
      changed++
    }
  }
  if (changed === 0) return 0
  try { await writeFile(file, JSON.stringify(doc), 'utf8') } catch (e) {
    throw errorWithStatus(`写入会话投影缓存失败：${String((e && e.message) || e)}`, 500, 'WM_CACHE_WRITE')
  }
  return changed
}

/* ------------------------------------------------------------------ 注册表归属 */

async function detachMembership(ent, sid) {
  if (!ent) return
  if (typeof ent.detachSession === 'function') { await ent.detachSession(sid); return }
  if (typeof ent.mutate === 'function') {
    await ent.mutate((current) => {
      const ids = current && Array.isArray(current.sessionIds) ? current.sessionIds : []
      if (!ids.map(String).includes(sid)) return current
      return { ...current, sessionIds: ids.filter((id) => String(id) !== sid) }
    })
    return
  }
  throw errorWithStatus(`工作区 ${ent.id} 不支持 detachSession / mutate，无法解除会话归属`, 500, 'WM_NO_DETACH')
}

async function attachMembership(ent, sid) {
  if (!ent) throw errorWithStatus('目标工作区在迁移过程中消失', 409, 'WM_WORKSPACE_VANISHED')
  if (typeof ent.attachSession === 'function') { await ent.attachSession(sid); return }
  if (typeof ent.mutate === 'function') {
    await ent.mutate((current) => {
      const ids = current && Array.isArray(current.sessionIds) ? current.sessionIds.map(String) : []
      if (ids.includes(sid)) return current
      return { ...current, sessionIds: [sid, ...ids] }
    })
    return
  }
  throw errorWithStatus(`工作区 ${ent.id} 不支持 attachSession / mutate，无法写入会话归属`, 500, 'WM_NO_ATTACH')
}

async function refreshRegistryIndex(sp, reg) {
  const headers = (await listEntries(sp)).map((e) => e.header)
  if (typeof reg.replaceHeaderIndex === 'function') await reg.replaceHeaderIndex(headers)
  if (typeof reg.rebuildEntities === 'function') reg.rebuildEntities()
}

function verifyAfterMove({ sp, reg, sid, targetId, newCwd }) {
  return (async () => {
    const after = await listEntries(sp)
    const entry = after.find((e) => e.id === sid)
    if (!entry) throw errorWithStatus(`迁移后校验失败：会话 ${sid} 不再可见`, 500, 'WM_VERIFY')
    if (norm(stripTrailingSep(entry.header.cwd || '')) !== norm(stripTrailingSep(newCwd))) {
      throw errorWithStatus(`迁移后校验失败：会话 ${sid} 的 cwd 未更新`, 500, 'WM_VERIFY')
    }
    const targetNow = workspaceById(reg, targetId)
    if (!targetNow || !memberIdsOf(targetNow).includes(sid)) {
      throw errorWithStatus(`迁移后校验失败：目标工作区没有计入会话 ${sid}`, 500, 'WM_REGISTRY_VERIFY')
    }
    if (reg && typeof reg.list === 'function') {
      for (const w of reg.list() || []) {
        if (String(w.id) === String(targetId)) continue
        if (memberIdsOf(w).includes(sid)) {
          throw errorWithStatus(`迁移后校验失败：会话 ${sid} 仍被其它工作区计入（${w.title || w.id}）`, 500, 'WM_REGISTRY_VERIFY')
        }
      }
    }
  })()
}

/* ------------------------------------------------------------------ 主流程 */

/**
 * 执行一次会话级迁移。record 由调用方持久化（状态、进度、错误写回 record）。
 * 失败时会把文件、缓存、注册表归属都回滚，并把 record.status 置为 failed。
 *
 * @param {object} params
 * @param {object} params.sp sessionPersistence
 * @param {object} params.reg workspaceRegistry
 * @param {object} params.record 会话迁移记录（就地更新）
 * @param {string} params.workDir 本次迁移专用的工作目录（stage/backup）
 * @param {(record:object)=>Promise<void>} params.persist 持久化回调
 * @param {object} [params.liveStore] 宿主 sessions 内存 store（有则尽力同步 header.cwd）
 * @param {{queueIfBusy?:boolean}} [params.options]
 */
export async function runSessionMove({ sp, reg, record, workDir, persist, liveStore, options = {} }) {
  const sid = String(record.sessionId)
  const targetId = String(record.targetWorkspaceId)
  const notes = Array.isArray(record.notes) ? record.notes : []
  record.notes = notes
  const notesPush = (text) => { if (!notes.includes(text)) notes.push(text) }

  const setPhase = async (phase, extra = {}) => {
    record.progress = { ...(record.progress || {}), phase, ...extra }
    record.updatedAt = nowIso()
    await persist(record)
  }

  // 清理本记录专用工作目录里的旧暂存；若还留有上次未回滚的备份副本，保留并提示。
  await cleanupWorkDirs(workDir, { notesPush })

  // ---- 1. 只读预检（记录字段与 warnings）
  const plan = await planSessionMove({ sp, reg, sessionId: sid, targetWorkspaceId: targetId })
  applyPlanToRecord(record, plan, notesPush)
  record.status = 'running'
  record.error = null
  record.progress = { phase: 'probe' }
  record.updatedAt = nowIso()
  await persist(record)
  if (!plan.locatable) throw errorWithStatus(`无法在磁盘上定位会话 ${sid} 的物理日志，已停止迁移`, 409, 'WM_LOCATE_FAILED')
  if (plan.targetDirExists) throw errorWithStatus(`会话 ${sid} 的目标位置已存在同名目录，已停止迁移：${plan.targetDir}`, 409, 'WM_TARGET_EXISTS')
  if (plan.alreadyAtTarget && !plan.needsRepair) {
    // 已在目标工作区且归属完整：幂等返回，不做任何写入。
    record.progress = { ...(record.progress || {}), phase: 'done' }
    record.status = 'done'
    record.error = null
    record.finishedAt = nowIso()
    record.updatedAt = nowIso()
    await persist(record)
    return { ok: true, noop: true }
  }

  // ---- 2. 写所有权探测：只探测目标这一个会话
  const owner = await probeWriter(sp, sid)
  if (owner) {
    const message = `会话 ${sid} 正被 DSH 打开（写权限被占用），无法安全迁移`
    if (options.queueIfBusy) {
      record.status = 'pending-restart'
      record.error = null
      record.progress = { ...(record.progress || {}), phase: 'waiting' }
      notesPush('已排队：重启 DSH 后（先不要打开该会话）插件会自动完成迁移。')
      record.updatedAt = nowIso()
      await persist(record)
      return { queued: true, busy: [sid] }
    }
    record.status = 'failed'
    record.error = message
    record.updatedAt = nowIso()
    await persist(record)
    throw errorWithStatus(message, 409, 'WM_SESSION_BUSY')
  }

  // ---- 3. 探测后重新预检，避免探测期间状态变化
  const fresh = await planSessionMove({ sp, reg, sessionId: sid, targetWorkspaceId: targetId })
  applyPlanToRecord(record, fresh, notesPush)
  await persist(record)
  if (!fresh.locatable) throw errorWithStatus(`无法在磁盘上定位会话 ${sid} 的物理日志，已停止迁移`, 409, 'WM_LOCATE_FAILED')
  if (fresh.targetDirExists) throw errorWithStatus(`会话 ${sid} 的目标位置已存在同名目录，已停止迁移：${fresh.targetDir}`, 409, 'WM_TARGET_EXISTS')

  const entries = await listEntries(sp)
  const entry = entries.find((e) => e.id === sid)
  if (!entry) throw errorWithStatus(`会话 ${sid} 在迁移准备期间消失`, 409, 'WM_SESSION_VANISHED')
  const artifacts = await locateSessionArtifacts(sp, entry.header)
  if (!artifacts) throw errorWithStatus(`无法定位会话 ${sid} 的物理日志，已停止迁移`, 409, 'WM_LOCATE_FAILED')
  const targetEnt = workspaceById(reg, targetId)
  if (!targetEnt) throw errorWithStatus(`目标工作区不存在：${targetId}`, 404, 'WM_WORKSPACE_NOT_FOUND')
  const targetPath = stripTrailingSep(String(targetEnt.path))
  const newCwd = targetPath
  const oldCwd = entry.header && typeof entry.header.cwd === 'string' ? entry.header.cwd : null
  const alreadyAtTarget = oldCwd !== null && norm(stripTrailingSep(oldCwd)) === norm(newCwd)
  if (alreadyAtTarget && !fresh.needsRepair) {
    record.status = 'done'
    record.error = null
    record.progress = { ...(record.progress || {}), phase: 'done' }
    record.finishedAt = nowIso()
    record.updatedAt = nowIso()
    await persist(record)
    return { ok: true, noop: true }
  }

  // 重新索引前先记下「旧归属」：回滚时只把这些工作区重新 attach 回去。
  const oldMemberIds = (reg.list() || [])
    .filter((w) => String(w.id) !== String(targetId) && memberIdsOf(w).includes(sid))
    .map((w) => String(w.id))

  const oldProjectDir = dirname(artifacts.sessionDir)
  const stagingRoot = join(workDir, 'stage')
  const backupRoot = join(workDir, 'backup')
  const moves = []
  const cacheSnapshot = []
  let registryTouched = false
  let targetAttached = false

  try {
    if (!alreadyAtTarget) {
      await setPhase('move')
      const move = await relocateSession({
        sp,
        header: entry.header,
        artifacts,
        newCwd,
        stagingRoot,
        backupRoot,
      })
      moves.push(move)
      // 尽力同步宿主内存态，避免后续追加写回旧路径
      try {
        const state = sp.states && sp.states.get && sp.states.get(sid)
        if (state && state.meta) state.meta = { ...state.meta, cwd: newCwd }
      } catch { /* best-effort */ }
      try {
        const live = liveStore && typeof liveStore.get === 'function' ? liveStore.get(sid) : null
        if (live) {
          if ('header' in live) live.header = { ...live.header, cwd: newCwd }
          if ('cwd' in live) live.cwd = newCwd
          if ('meta' in live) live.meta = { ...live.meta, cwd: newCwd }
        }
      } catch { /* best-effort */ }

      await setPhase('cache')
      const patched = await patchSessionProjectionCache({
        sp,
        sessionId: sid,
        newCwd,
        notesPush,
        snapshot: cacheSnapshot,
      })
      if (patched > 0) notesPush(`已同步会话投影缓存的 ${patched} 处路径字段。`)
    }

    // ---- 4. 注册表：先重新索引 header，再从所有非目标工作区 detach，最后 attach 到目标
    await setPhase('registry')
    registryTouched = true
    await refreshRegistryIndex(sp, reg)
    for (const ws of reg.list() || []) {
      if (String(ws.id) === String(targetId)) continue
      await detachMembership(ws, sid)
    }
    const targetFresh = workspaceById(reg, targetId)
    await attachMembership(targetFresh, sid)
    targetAttached = true
    if (typeof reg.rebuildEntities === 'function') reg.rebuildEntities()

    await setPhase('verify')
    await verifyAfterMove({ sp, reg, sid, targetId, newCwd })
  } catch (error) {
    // ---- 回滚：先恢复物理文件，再还原缓存，最后按旧归属恢复注册表
    let rollbackOk = true
    for (const move of moves.slice().reverse()) {
      await rollbackSession(move)
    }
    if (moves.length > 0) {
      const restored = await pathExists(artifacts.sessionDir)
      if (!restored) {
        rollbackOk = false
        notesPush(`会话文件回滚未完成，请检查：${backupRoot} 与 ${artifacts.sessionDir}`)
      }
    }
    try { await restoreProjectionCache(cacheSnapshot) } catch { /* ignore */ }

    if (registryTouched) {
      try {
        // 物理文件已复原，重新按磁盘头 cwd 索引（旧路径）
        await refreshRegistryIndex(sp, reg)
        if (targetAttached) {
          try { await detachMembership(workspaceById(reg, targetId), sid) } catch { /* ignore */ }
        }
        for (const id of oldMemberIds) {
          try { await attachMembership(workspaceById(reg, id), sid) } catch { /* ignore */ }
        }
        if (typeof reg.rebuildEntities === 'function') reg.rebuildEntities()
      } catch { /* ignore */ }
    }

    await cleanupWorkDirs(workDir, { notesPush })
    record.status = 'failed'
    record.error = String((error && error.message) || error)
    record.notes = notes
    record.updatedAt = nowIso()
    await persist(record)
    throw error
  }

  // ---- 5. 成功收尾
  await cleanupWorkDirs(workDir, { notesPush, backupIsRedundant: true })
  if (!alreadyAtTarget && moves.length > 0) await pruneEmptyProjectDirs([oldProjectDir])
  record.status = 'done'
  record.error = null
  record.notes = notes
  record.progress = { ...(record.progress || {}), phase: 'done' }
  record.finishedAt = nowIso()
  record.updatedAt = nowIso()
  await persist(record)
  return { ok: true, sessions: 1, alreadyAtTarget }
}
