/**
 * dsh-workspace-migrator — Host 半。
 *
 * 暴露同源 HTTP 接口 `/workspace-migrator/*`，设置面板里的 Client 半只做展示与触发：
 *   GET  /workspace-migrator/state                  列出工作区 + 会话 + 迁移记录 + 能力探测
 *   POST /workspace-migrator/plan                   工作区迁移预检（不改任何东西）
 *   POST /workspace-migrator/migrate                发起工作区迁移（异步执行，前端轮询 state）
 *   POST /workspace-migrator/delete-source          删除原工作区目录（仅迁移成功后）
 *   POST /workspace-migrator/dismiss                移除一条工作区迁移记录
 *   POST /workspace-migrator/session/plan           会话迁移预检（只读）
 *   POST /workspace-migrator/session/move           把指定会话移动到指定工作区（异步执行）
 *   POST /workspace-migrator/session/dismiss        移除一条会话迁移记录
 *
 * 所有异常都转成 JSON 错误返回，绝不让插件 apply 抛错（会拖垮整个宿主启动）。
 *
 * 安全：写接口（plan / migrate / delete-source / dismiss）只接受同源 POST + JSON，
 * 防止本机其它网页用伪造请求触发迁移或删除（见 guardWrite）。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { deleteSource, listWorkspaces, planMigration, runMigration } from './migrate.js'
import { listSessionSummaries, planSessionMove, runSessionMove } from './session-migrate.js'

export const inject = ['webServer', 'workspaceRegistry', 'sessionPersistence']

const SCHEMA_VERSION = 2
const MAX_RECORDS = 50
const MAX_SESSION_MOVES = 50

function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function errorStatus(error) {
  return error && Number.isInteger(error.status) ? error.status : 500
}

function fail(res, error) {
  json(res, {
    ok: false,
    error: String((error && error.message) || error),
    code: (error && error.code) || 'WM_ERROR',
  }, errorStatus(error))
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    chunks.push(chunk)
    total += chunk.length
    if (total > (1 << 20)) return null
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

/**
 * 写接口的同源校验：只接受浏览器同源 POST + JSON。
 * 目的：防止本机其它网页用伪造请求触发迁移 / 删除源工作区（CSRF）。
 * allowCrossSite=true 时全部放行（仅在面板被跨源嵌入时使用，不建议）。
 */
function guardWrite(req, res, allowCrossSite) {
  if (allowCrossSite) return true
  const method = String((req && req.method) || '').toUpperCase()
  if (method !== 'POST') {
    json(res, { ok: false, error: '只接受 POST 请求', code: 'WM_METHOD' }, 405)
    return false
  }
  const headers = (req && req.headers) || {}
  const contentType = String(headers['content-type'] || '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    json(res, { ok: false, error: 'content-type 必须是 application/json', code: 'WM_CONTENT_TYPE' }, 415)
    return false
  }
  const site = String(headers['sec-fetch-site'] || '').toLowerCase()
  if (site && site !== 'same-origin' && site !== 'none') {
    json(res, { ok: false, error: '拒绝跨站请求', code: 'WM_CROSS_SITE' }, 403)
    return false
  }
  const origin = headers.origin ? String(headers.origin) : ''
  const host = headers.host ? String(headers.host) : ''
  if (origin && host) {
    let originHost = ''
    try { originHost = new URL(origin).host } catch { originHost = '' }
    if (originHost && originHost !== host) {
      json(res, { ok: false, error: '拒绝跨源请求', code: 'WM_CROSS_ORIGIN' }, 403)
      return false
    }
  }
  return true
}

function normalizeDoc(raw) {
  const migrations = raw && Array.isArray(raw.migrations) ? raw.migrations.filter((m) => m && typeof m.id === 'string') : []
  const sessionMoves = raw && Array.isArray(raw.sessionMoves) ? raw.sessionMoves.filter((m) => m && typeof m.id === 'string') : []
  return {
    schemaVersion: SCHEMA_VERSION,
    migrations: migrations.slice(0, MAX_RECORDS),
    sessionMoves: sessionMoves.slice(0, MAX_SESSION_MOVES),
  }
}

function createStore(dir) {
  const file = join(dir, 'state.json')
  let chain = Promise.resolve()

  async function read() {
    try { return normalizeDoc(JSON.parse(await readFile(file, 'utf8'))) } catch { return { schemaVersion: SCHEMA_VERSION, migrations: [], sessionMoves: [] } }
  }

  async function write(doc) {
    await mkdir(dir, { recursive: true })
    const tmp = join(dir, `.state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`)
    try {
      await writeFile(tmp, JSON.stringify(normalizeDoc(doc), null, 2), 'utf8')
      // Windows 上杀毒/索引器可能瞬时占用目标文件，rename 偶发 EPERM/EBUSY；短暂重试即可。
      let lastError = null
      for (let attempt = 0; attempt < 8; attempt++) {
        try { await rename(tmp, file); lastError = null; break } catch (error) {
          lastError = error
          if (!error || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) break
          await delay(15 * (attempt + 1))
        }
      }
      if (lastError) throw lastError
    } catch (e) {
      // 写失败时别留下半截临时文件
      try { await rm(tmp, { force: true }) } catch { /* ignore */ }
      throw e
    }
  }

  /** 清掉上次进程崩溃遗留的临时状态文件（.state-<pid>-<ts>.tmp）。 */
  async function sweep() {
    let names = []
    try { names = await readdir(dir) } catch { return }
    for (const name of names) {
      if (!/^\.state-\d+-\d+(?:-[a-z0-9]+)?\.tmp$/.test(name)) continue
      try { await rm(join(dir, name), { force: true }) } catch { /* ignore */ }
    }
  }

  function mutate(fn) {
    const operation = chain.then(async () => {
      const doc = await read()
      const result = await fn(doc)
      await write(doc)
      return result
    })
    chain = operation.catch(() => {})
    return operation
  }

  return {
    dir,
    sweep,
    list: async () => (await read()).migrations,
    get: async (id) => (await read()).migrations.find((m) => m.id === id) || null,
    upsert: (record) => mutate((doc) => {
      const index = doc.migrations.findIndex((m) => m.id === record.id)
      if (index >= 0) doc.migrations[index] = record
      else doc.migrations.unshift(record)
      doc.migrations = doc.migrations.slice(0, MAX_RECORDS)
      return record
    }),
    remove: (id) => mutate((doc) => {
      const before = doc.migrations.length
      doc.migrations = doc.migrations.filter((m) => m.id !== id)
      return before - doc.migrations.length
    }),
    listSessionMoves: async () => (await read()).sessionMoves,
    getSessionMove: async (id) => (await read()).sessionMoves.find((m) => m.id === id) || null,
    upsertSessionMove: (record) => mutate((doc) => {
      const index = doc.sessionMoves.findIndex((m) => m.id === record.id)
      if (index >= 0) doc.sessionMoves[index] = record
      else doc.sessionMoves.unshift(record)
      doc.sessionMoves = doc.sessionMoves.slice(0, MAX_SESSION_MOVES)
      return record
    }),
    removeSessionMove: (id) => mutate((doc) => {
      const before = doc.sessionMoves.length
      doc.sessionMoves = doc.sessionMoves.filter((m) => m.id !== id)
      return before - doc.sessionMoves.length
    }),
  }
}

function capabilitiesOf(sp, reg) {
  return {
    list: typeof (sp && sp.list) === 'function',
    open: typeof (sp && sp.open) === 'function',
    reindex: typeof (reg && reg.replaceHeaderIndex) === 'function',
    rebuild: typeof (reg && reg.rebuildEntities) === 'function',
    mutate: true, // 实体级 mutate 在运行时校验
    attachSession: true, // 优先用实体 attachSession / detachSession；缺失时回退 mutate
  }
}

export function apply(ctx, config = {}) {
  const sp = ctx.sessionPersistence
  const reg = ctx.workspaceRegistry
  const stateDir = config && typeof config.stateDir === 'string' && config.stateDir.trim().length > 0
    ? config.stateDir.trim()
    : join(homedir(), '.dsh', 'workspace-migrator')
  const resumeWindowMs = config && Number.isFinite(Number(config.resumeWindowMs)) ? Number(config.resumeWindowMs) : 30000
  const allowCrossSite = Boolean(config && config.allowCrossSite)
  const store = createStore(stateDir)
  // 启动即清理上次崩溃遗留的临时状态文件
  void store.sweep().catch(() => {})
  const workDir = join(stateDir, 'work')
  const sessionWorkRoot = join(stateDir, 'session-work')
  const disposers = []
  let runningId = null
  let runningKind = null

  const persist = (record) => store.upsert(record)
  const persistSessionMove = (record) => store.upsertSessionMove(record)

  /**
   * 上次进程在迁移中途被杀：把遗留的 running 记录标记为失败，避免面板一直显示「迁移中」。
   * 不做自动回滚（可能只搬了一半），只在记录里写清楚去哪儿核对。
   */
  async function sweepStaleRunning() {
    const records = await store.list()
    for (const record of records) {
      if (record.status !== 'running') continue
      record.status = 'failed'
      record.error = '迁移过程中进程退出，迁移未完成（未自动回滚）。'
      const notes = Array.isArray(record.notes) ? record.notes : []
      const note = `上次运行在迁移中途中断；${join(stateDir, 'work', 'backup')} 里可能还有会话副本（插件不会自动删），请人工核对后重试。`
      if (!notes.includes(note)) notes.push(note)
      record.notes = notes
      record.updatedAt = new Date().toISOString()
      await store.upsert(record)
    }
    for (const record of await store.listSessionMoves()) {
      if (record.status !== 'running') continue
      record.status = 'failed'
      record.error = '会话移动过程中进程退出，迁移未完成（未自动回滚）。'
      const notes = Array.isArray(record.notes) ? record.notes : []
      const backupHint = join(sessionWorkRoot, String(record.id), 'backup')
      const note = `上次运行在会话移动中途中断；${backupHint} 里可能还有会话副本（插件不会自动删），请人工核对后重试。`
      if (!notes.includes(note)) notes.push(note)
      record.notes = notes
      record.updatedAt = new Date().toISOString()
      await store.upsertSessionMove(record)
    }
  }
  void sweepStaleRunning().catch(() => {})

  async function startMigration(record, options) {
    if (runningId) throw Object.assign(new Error('已有迁移在执行，请等待其完成'), { status: 409, code: 'WM_BUSY' })
    runningId = record.id
    runningKind = 'workspace'
    try {
      await runMigration({
        sp,
        reg,
        record,
        workDir,
        persist,
        liveStore: typeof ctx.get === 'function' ? ctx.get('sessions') : null,
        options,
      })
    } catch (error) {
      record.status = record.status === 'pending-restart' ? 'pending-restart' : 'failed'
      record.error = String((error && error.message) || error)
      record.updatedAt = new Date().toISOString()
      try { await persist(record) } catch { /* ignore */ }
      try { console.warn('[dsh-workspace-migrator] 迁移失败：' + record.error) } catch { /* ignore */ }
    } finally {
      runningId = null
      runningKind = null
    }
  }

  async function startSessionMove(record, options) {
    if (runningId) throw Object.assign(new Error('已有迁移在执行，请等待其完成'), { status: 409, code: 'WM_BUSY' })
    runningId = record.id
    runningKind = 'session'
    try {
      await runSessionMove({
        sp,
        reg,
        record,
        workDir: join(sessionWorkRoot, String(record.id)),
        persist: persistSessionMove,
        liveStore: typeof ctx.get === 'function' ? ctx.get('sessions') : null,
        options,
      })
    } catch (error) {
      record.status = record.status === 'pending-restart' ? 'pending-restart' : 'failed'
      record.error = String((error && error.message) || error)
      record.updatedAt = new Date().toISOString()
      try { await persistSessionMove(record) } catch { /* ignore */ }
      try { console.warn('[dsh-workspace-migrator] 会话迁移失败：' + record.error) } catch { /* ignore */ }
    } finally {
      runningId = null
      runningKind = null
    }
  }

  async function resumePending() {
    if (runningId) return
    const records = await store.list()
    for (const record of records) {
      if (record.status !== 'pending-restart') continue
      if (runningId) return
      record.resume = true
      record.status = 'running'
      record.updatedAt = new Date().toISOString()
      await persist(record)
      await startMigration(record, { queueIfBusy: true })
    }
  }

  async function resumePendingSessionMoves() {
    if (runningId) return
    const records = await store.listSessionMoves()
    for (const record of records) {
      if (record.status !== 'pending-restart') continue
      if (runningId) return
      record.resume = true
      record.status = 'running'
      record.updatedAt = new Date().toISOString()
      await persistSessionMove(record)
      await startSessionMove(record, { queueIfBusy: true })
    }
  }

  /** 启动后依次续跑等待重启的工作区迁移与会话迁移（同一时间只允许一个搬运操作）。 */
  async function resumePendingAll() {
    if (runningId) return
    await resumePending()
    if (runningId) return
    await resumePendingSessionMoves()
  }

  try {
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/state',
      handler: async (req, res) => {
        try {
          let sessions = []
          let sessionsError = null
          try { sessions = await listSessionSummaries({ sp, reg }) } catch (error) {
            sessionsError = String((error && error.message) || error)
          }
          json(res, {
            ok: true,
            running: runningId,
            runningKind,
            capabilities: capabilitiesOf(sp, reg),
            workspaces: listWorkspaces(reg),
            sessions,
            sessionsError,
            migrations: await store.list(),
            sessionMoves: await store.listSessionMoves(),
          })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/plan',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          if (!body || typeof body.sourcePath !== 'string' || typeof body.targetPath !== 'string') {
            return json(res, { ok: false, error: '缺少 sourcePath / targetPath', code: 'WM_BAD_INPUT' }, 400)
          }
          const plan = await planMigration({
            sp,
            reg,
            sourcePath: body.sourcePath,
            targetPath: body.targetPath,
            folderName: typeof body.folderName === 'string' ? body.folderName : undefined,
          })
          json(res, { ok: true, plan })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/migrate',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          if (!body || typeof body.sourcePath !== 'string' || typeof body.targetPath !== 'string') {
            return json(res, { ok: false, error: '缺少 sourcePath / targetPath', code: 'WM_BAD_INPUT' }, 400)
          }
          if (runningId) {
            return json(res, { ok: false, error: '已有迁移在执行，请等待其完成', code: 'WM_BUSY' }, 409)
          }
          const record = {
            id: randomUUID(),
            status: 'running',
            sourcePath: body.sourcePath,
            targetPath: body.targetPath,
            folderName: typeof body.folderName === 'string' ? body.folderName : undefined,
            destPath: null,
            workspaceIds: [],
            workspaces: [],
            sessionIds: [],
            progress: { phase: 'plan', sessionsTotal: 0, sessionsDone: 0, filesCopied: 0, bytesCopied: 0 },
            notes: [],
            error: null,
            copied: false,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
          await persist(record)
          // 异步执行：复制大目录可能耗时很久，HTTP 请求不等待
          void startMigration(record, { queueIfBusy: body.queueIfBusy !== false })
          json(res, { ok: true, migration: record })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/delete-source',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          const id = body && typeof body.migrationId === 'string' ? body.migrationId : null
          if (!id) return json(res, { ok: false, error: '缺少 migrationId', code: 'WM_BAD_INPUT' }, 400)
          const record = await store.get(id)
          if (!record) return json(res, { ok: false, error: '记录不存在', code: 'WM_NOT_FOUND' }, 404)
          await deleteSource({ sp, record })
          await persist(record)
          json(res, { ok: true, migration: record })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/dismiss',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          const id = body && typeof body.migrationId === 'string' ? body.migrationId : null
          if (!id) return json(res, { ok: false, error: '缺少 migrationId', code: 'WM_BAD_INPUT' }, 400)
          if (runningId === id) return json(res, { ok: false, error: '迁移执行中，无法移除', code: 'WM_BUSY' }, 409)
          const removed = await store.remove(id)
          json(res, { ok: true, removed })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/session/plan',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          if (!body || typeof body.sessionId !== 'string' || typeof body.targetWorkspaceId !== 'string') {
            return json(res, { ok: false, error: '缺少 sessionId / targetWorkspaceId', code: 'WM_BAD_INPUT' }, 400)
          }
          const plan = await planSessionMove({
            sp,
            reg,
            sessionId: body.sessionId,
            targetWorkspaceId: body.targetWorkspaceId,
          })
          json(res, { ok: true, plan })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/session/move',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          if (!body || typeof body.sessionId !== 'string' || typeof body.targetWorkspaceId !== 'string') {
            return json(res, { ok: false, error: '缺少 sessionId / targetWorkspaceId', code: 'WM_BAD_INPUT' }, 400)
          }
          if (runningId) {
            return json(res, { ok: false, error: '已有迁移在执行，请等待其完成', code: 'WM_BUSY' }, 409)
          }
          // 先做一次只读预检，确认会话与目标工作区存在并填充记录里的展示字段
          const plan = await planSessionMove({
            sp,
            reg,
            sessionId: body.sessionId,
            targetWorkspaceId: body.targetWorkspaceId,
          })
          const now = new Date().toISOString()
          const record = {
            id: randomUUID(),
            kind: 'session',
            status: 'running',
            sessionId: plan.sessionId,
            sessionTitle: plan.title,
            oldCwd: plan.oldCwd,
            newCwd: plan.newCwd,
            oldWorkspaceId: plan.oldWorkspace ? plan.oldWorkspace.id : null,
            oldWorkspaceTitle: plan.oldWorkspace ? plan.oldWorkspace.title : null,
            targetWorkspaceId: plan.targetWorkspace.id,
            targetWorkspaceTitle: plan.targetWorkspace.title,
            alreadyAtTarget: plan.alreadyAtTarget,
            needsRepair: plan.needsRepair,
            progress: { phase: 'plan' },
            notes: [],
            error: null,
            createdAt: now,
            updatedAt: now,
          }
          await persistSessionMove(record)
          // 异步执行：改写日志头与搬会话目录可能耗时；前端轮询 state
          void startSessionMove(record, { queueIfBusy: body.queueIfBusy !== false }).catch((error) => {
            try { console.warn('[dsh-workspace-migrator] 会话迁移启动失败：' + String((error && error.message) || error)) } catch { /* ignore */ }
          })
          json(res, { ok: true, sessionMove: record })
        } catch (error) { fail(res, error) }
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/workspace-migrator/session/dismiss',
      handler: async (req, res) => {
        try {
          if (!guardWrite(req, res, allowCrossSite)) return
          const body = await readJsonBody(req)
          const id = body && typeof body.moveId === 'string' ? body.moveId : null
          if (!id) return json(res, { ok: false, error: '缺少 moveId', code: 'WM_BAD_INPUT' }, 400)
          if (runningId === id) return json(res, { ok: false, error: '迁移执行中，无法移除', code: 'WM_BUSY' }, 409)
          const removed = await store.removeSessionMove(id)
          json(res, { ok: true, removed })
        } catch (error) { fail(res, error) }
      },
    }))
  } catch (error) {
    try { console.warn('[dsh-workspace-migrator] 注册接口失败：' + String((error && error.message) || error)) } catch { /* ignore */ }
  }

  // 启动后自动续跑「等待重启」的迁移（单写者所有权只在进程退出时释放）
  const timers = []
  if (resumeWindowMs > 0) {
    for (const ms of [0, 1000, 3000, 8000, 15000, 30000].filter((value) => value <= resumeWindowMs)) {
      const timer = setTimeout(() => { resumePendingAll().catch(() => {}) }, ms)
      if (timer && typeof timer.unref === 'function') timer.unref()
      timers.push(timer)
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const timer of timers) clearTimeout(timer)
      for (const dispose of disposers) { try { dispose() } catch { /* ignore */ } }
    }, 'dsh-workspace-migrator: routes + resume timers')
  }

  return () => {
    for (const timer of timers) clearTimeout(timer)
    for (const dispose of disposers) { try { dispose() } catch { /* ignore */ } }
  }
}
