/**
 * Host 半（HTTP 接口）自测：写接口同源校验 + 崩溃遗留状态收敛。
 * 全部在临时目录里跑，不碰任何真实 DSH 数据。
 *
 * 运行见同目录 README.md。
 */
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

const LIB = new URL('../lib/', import.meta.url)
const { apply } = await import(new URL('host.js', LIB).href)
const { projectKeyFor, encodeSegmentFor } = await import(new URL('session-paths.js', LIB).href)
const { readLogHeader } = await import(new URL('zstd-frame.js', LIB).href)

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
  if (!ok) failures++
}

const HOST = '127.0.0.1:4321'
const SAME_ORIGIN = {
  'content-type': 'application/json',
  origin: `http://${HOST}`,
  'sec-fetch-site': 'same-origin',
}

function makeReq({ method = 'POST', headers = {}, body } = {}) {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  return {
    method,
    headers: { host: HOST, ...headers },
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload, 'utf8')
    },
  }
}

function makeRes() {
  return {
    status: 0,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text },
    json() { try { return JSON.parse(this.body) } catch { return null } },
  }
}

async function boot(stateDir, config = {}, overrides = {}) {
  const routes = new Map()
  const ctx = {
    sessionPersistence: overrides.sessionPersistence || {
      root: join(stateDir, 'sessions'),
      states: new Map(),
      async list() { return [] },
      async open() { return { close: async () => {} } },
    },
    workspaceRegistry: overrides.workspaceRegistry || {
      list: () => [],
      get: () => null,
      replaceHeaderIndex() {},
      rebuildEntities() {},
    },
    webServer: {
      register(def) { routes.set(def.path, def.handler); return () => routes.delete(def.path) },
    },
  }
  const dispose = apply(ctx, { stateDir, resumeWindowMs: 0, ...config })
  return { routes, dispose }
}

async function call(routes, path, reqOptions) {
  const handler = routes.get(path)
  if (!handler) throw new Error(`路由未注册：${path}`)
  const res = makeRes()
  await handler(makeReq(reqOptions), res)
  return { status: res.status, data: res.json() }
}

const exists = (p) => stat(p).then(() => true, () => false)
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms))

/* ===== 场景 1：写接口同源校验 ===== */
{
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-host-')))
  const stateDir = join(base, 'state')
  const { routes, dispose } = await boot(stateDir)

  let r = await call(routes, '/workspace-migrator/migrate', { method: 'GET' })
  check('非 POST 被拒绝', r.status === 405 && r.data && r.data.code === 'WM_METHOD', `${r.status} ${r.data && r.data.code}`)

  r = await call(routes, '/workspace-migrator/migrate', {
    headers: { 'content-type': 'text/plain' },
    body: { sourcePath: 'C:\\a', targetPath: 'C:\\b' },
  })
  check('非 JSON content-type 被拒绝', r.status === 415 && r.data && r.data.code === 'WM_CONTENT_TYPE', `${r.status} ${r.data && r.data.code}`)

  r = await call(routes, '/workspace-migrator/migrate', {
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: { sourcePath: 'C:\\a', targetPath: 'C:\\b' },
  })
  check('跨站请求被拒绝', r.status === 403 && r.data && r.data.code === 'WM_CROSS_SITE', `${r.status} ${r.data && r.data.code}`)

  r = await call(routes, '/workspace-migrator/plan', {
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: { sourcePath: 'C:\\a', targetPath: 'C:\\b' },
  })
  check('跨源请求被拒绝', r.status === 403 && r.data && r.data.code === 'WM_CROSS_ORIGIN', `${r.status} ${r.data && r.data.code}`)

  r = await call(routes, '/workspace-migrator/dismiss', { headers: SAME_ORIGIN, body: { migrationId: 'not-exist' } })
  check('同源 POST 正常放行', r.status === 200 && r.data && r.data.ok === true, `${r.status} ${JSON.stringify(r.data)}`)

  r = await call(routes, '/workspace-migrator/state', { method: 'GET', headers: { accept: 'application/json' } })
  check('只读 state 接口不受限制', r.status === 200 && r.data && r.data.ok === true, String(r.status))
  check('state 返回 sessions / sessionMoves 数组',
    Array.isArray(r.data.sessions) && Array.isArray(r.data.sessionMoves) && r.data.runningKind === null)

  r = await call(routes, '/workspace-migrator/session/plan', { method: 'GET' })
  check('会话预检接口也拒绝非 POST', r.status === 405 && r.data && r.data.code === 'WM_METHOD', String(r.status))
  r = await call(routes, '/workspace-migrator/session/move', {
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: { sessionId: 's', targetWorkspaceId: 'w' },
  })
  check('会话移动接口拒绝跨站请求', r.status === 403 && r.data && r.data.code === 'WM_CROSS_SITE', String(r.status))
  r = await call(routes, '/workspace-migrator/session/move', { headers: SAME_ORIGIN, body: { sessionId: 's' } })
  check('会话移动接口缺少 targetWorkspaceId 报 400', r.status === 400 && r.data && r.data.code === 'WM_BAD_INPUT', String(r.status))
  r = await call(routes, '/workspace-migrator/session/dismiss', { headers: SAME_ORIGIN, body: {} })
  check('会话记录移除接口缺少 moveId 报 400', r.status === 400 && r.data && r.data.code === 'WM_BAD_INPUT', String(r.status))

  dispose()
  await rm(base, { recursive: true, force: true })
}

/* ===== 场景 2：allowCrossSite=true 时放行（逃生舱） ===== */
{
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-host-')))
  const stateDir = join(base, 'state')
  const { routes, dispose } = await boot(stateDir, { allowCrossSite: true })
  const r = await call(routes, '/workspace-migrator/dismiss', {
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' },
    body: { migrationId: 'not-exist' },
  })
  check('allowCrossSite=true 时跨站放行', r.status === 200 && r.data && r.data.ok === true, `${r.status} ${JSON.stringify(r.data)}`)
  dispose()
  await rm(base, { recursive: true, force: true })
}

/* ===== 场景 3：崩溃遗留状态收敛（running → failed、临时状态文件被清） ===== */
{
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-host-')))
  const stateDir = join(base, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'state.json'), JSON.stringify({
    schemaVersion: 1,
    migrations: [
      { id: 'rec-running', status: 'running', sourcePath: 'C:\\a', targetPath: 'C:\\b', notes: [] },
      { id: 'rec-done', status: 'done', sourcePath: 'C:\\c', targetPath: 'C:\\d', notes: [] },
    ],
  }), 'utf8')
  const staleTmp = join(stateDir, '.state-12345-1700000000000.tmp')
  await writeFile(staleTmp, '{', 'utf8')

  const { routes, dispose } = await boot(stateDir)
  await tick()

  const r = await call(routes, '/workspace-migrator/state', { method: 'GET' })
  const list = (r.data && r.data.migrations) || []
  const running = list.find((m) => m.id === 'rec-running')
  const done = list.find((m) => m.id === 'rec-done')
  check('遗留 running 记录被标记为 failed', !!running && running.status === 'failed', running ? running.status : 'not found')
  check('失败原因写明中途中断', !!running && /中断|进程退出/.test(String(running.error || '')), running ? String(running.error) : '')
  check('记录里提示去 work/backup 核对',
    !!running && (running.notes || []).some((n) => n.includes('backup')), running ? JSON.stringify(running.notes) : '')
  check('已完成的记录不受影响', !!done && done.status === 'done', done ? done.status : 'not found')
  check('崩溃遗留的临时状态文件被清掉', !(await exists(staleTmp)))

  const onDisk = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'))
  check('收敛结果已落盘', (onDisk.migrations || []).find((m) => m.id === 'rec-running')?.status === 'failed')

  dispose()
  await rm(base, { recursive: true, force: true })
}

/* ===== 场景 4：崩溃遗留的会话迁移记录也被收敛（running → failed） ===== */
{
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-host-')))
  const stateDir = join(base, 'state')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'state.json'), JSON.stringify({
    schemaVersion: 1,
    migrations: [],
    sessionMoves: [
      { id: 'move-running', status: 'running', sessionId: 'session-a', targetWorkspaceId: 'ws-b', notes: [] },
      { id: 'move-done', status: 'done', sessionId: 'session-c', targetWorkspaceId: 'ws-b', notes: [] },
      { id: 'move-queued', status: 'pending-restart', sessionId: 'session-d', targetWorkspaceId: 'ws-b', notes: [] },
    ],
  }), 'utf8')
  const { routes, dispose } = await boot(stateDir)
  await tick()
  const r = await call(routes, '/workspace-migrator/state', { method: 'GET' })
  const moves = (r.data && r.data.sessionMoves) || []
  const running = moves.find((m) => m.id === 'move-running')
  const done = moves.find((m) => m.id === 'move-done')
  const queued = moves.find((m) => m.id === 'move-queued')
  check('遗留 running 的会话迁移记录被标为 failed',
    !!running && running.status === 'failed' && /进程退出|中断/.test(String(running.error || '')), running ? running.status : 'not found')
  check('会话迁移遗留记录提示检查 session-work',
    !!running && (running.notes || []).some((n) => n.includes('session-work')), running ? JSON.stringify(running.notes) : '')
  check('已完成/排队中的会话迁移记录不受崩溃收敛影响',
    !!done && done.status === 'done' && !!queued && queued.status === 'pending-restart')
  const onDisk = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'))
  check('会话迁移的收敛结果已落盘且旧 migrations 保留',
    Array.isArray(onDisk.migrations) && onDisk.sessionMoves.find((m) => m.id === 'move-running')?.status === 'failed')
  dispose()
  await rm(base, { recursive: true, force: true })
}

/* ===== 场景 5：Host 会话迁移接口端到端（预检 → 移动 → 轮询 → 移除记录） ===== */
{
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-host-')))
  const stateDir = join(base, 'state')
  const sessionsRoot = join(base, '.dsh', 'sessions')
  const cacheDir = join(base, '.dsh', 'storages', 'session_projcache', 'sessions')
  const wsA = join(base, 'ws-a')
  const wsB = join(base, 'ws-b')
  await mkdir(sessionsRoot, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  await mkdir(wsA, { recursive: true })
  await mkdir(wsB, { recursive: true })
  await mkdir(join(wsA, 'nested'), { recursive: true })
  const sid = 'session-host-move'
  const sdir = join(sessionsRoot, projectKeyFor(wsA), encodeSegmentFor(sid))
  await mkdir(sdir, { recursive: true })
  const headerFrame = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', id: sid, cwd: wsA, createdAt: '2026-12-16T00:00:00.000Z' }) + '\n'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
  const bodyFrame = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'message', text: 'hi' }) + '\n'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
  await writeFile(join(sdir, 'session.v4.jsonl.zstd'), Buffer.concat([headerFrame, bodyFrame]))
  await writeFile(join(cacheDir, sid + '.json'), JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1, cwd: wsA, isSeeded: false, inheritedEventCount: 0 },
      rows: { title: { ver: 1, seq: 1, val: 'Host 测试会话' }, workingDirectory: { ver: 3, seq: 1, val: wsA } },
    },
  }))
  const cachePath = join(cacheDir, sid + '.json')

  const GEN_RE = /^session(\.v\d+)?\.jsonl(\.zst(d)?)?$/
  const sp = {
    root: sessionsRoot,
    states: new Map(),
    async list() {
      const out = []
      for (const proj of await readdir(sessionsRoot, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue
        for (const seg of await readdir(join(sessionsRoot, proj.name), { withFileTypes: true })) {
          if (!seg.isDirectory()) continue
          const dir = join(sessionsRoot, proj.name, seg.name)
          const files = (await readdir(dir)).filter((n) => GEN_RE.test(n))
          if (!files.length) continue
          out.push({ header: (await readLogHeader(join(dir, files[0]))).header })
        }
      }
      return out
    },
    async open() { return { close: async () => {} } },
  }
  const raw = new Map([
    ['ws-a', { id: 'ws-a', title: '工作区A', path: wsA, sessionIds: [sid] }],
    ['ws-b', { id: 'ws-b', title: '工作区B', path: wsB, sessionIds: [] }],
  ])
  const headers = new Map([[sid, wsA]])
  const entities = new Map([...raw.keys()].map((id) => [id, {
    id,
    get title() { return raw.get(id).title },
    get path() { return raw.get(id).path },
    get sessionIds() { const r = raw.get(id); return r.sessionIds.filter((x) => headers.get(String(x)) === r.path) },
    async attachSession(x) {
      const s = String(x); const r = raw.get(id)
      if (!r.sessionIds.includes(s) && headers.get(s) !== r.path) throw new Error('cwd mismatch')
      if (!r.sessionIds.includes(s)) r.sessionIds = [s, ...r.sessionIds]
    },
    async detachSession(x) { const r = raw.get(id); r.sessionIds = r.sessionIds.filter((v) => v !== String(x)) },
    async mutate() { throw new Error('not used') },
  }]))
  const reg = {
    list: () => [...entities.values()],
    get: (id) => entities.get(id) || null,
    replaceHeaderIndex(list) { headers.clear(); for (const h of list) headers.set(String(h.id), h.cwd) },
    rebuildEntities() {},
  }
  const { routes, dispose } = await boot(stateDir, { resumeWindowMs: 0 }, { sessionPersistence: sp, workspaceRegistry: reg })

  let r = await call(routes, '/workspace-migrator/state', { method: 'GET' })
  check('Host state 列出可迁移会话并给出现工作区',
    r.status === 200 && r.data.sessions.length === 1 && r.data.sessions[0].title === 'Host 测试会话'
    && r.data.sessions[0].workspaceId === 'ws-a', JSON.stringify(r.data.sessions))

  r = await call(routes, '/workspace-migrator/session/plan', { headers: SAME_ORIGIN, body: { sessionId: sid, targetWorkspaceId: 'ws-b' } })
  check('Host 会话预检接口返回计划', r.status === 200 && r.data.ok === true && r.data.plan.newCwd === wsB && r.data.plan.locatable === true)
  check('Host 预检不改数据', (await readLogHeader(join(sdir, 'session.v4.jsonl.zstd'))).header.cwd === wsA && headers.get(sid) === wsA)

  r = await call(routes, '/workspace-migrator/session/move', { headers: SAME_ORIGIN, body: { sessionId: sid, targetWorkspaceId: 'ws-b' } })
  check('Host 会话移动接口返回 running 记录', r.status === 200 && r.data.ok === true && r.data.sessionMove.status === 'running' && !!r.data.sessionMove.id)
  const moveId = r.data.sessionMove.id
  let final = null
  for (let i = 0; i < 100; i++) {
    await tick(25)
    const s = await call(routes, '/workspace-migrator/state', { method: 'GET' })
    final = (s.data.sessionMoves || []).find((m) => m.id === moveId)
    if (final && final.status !== 'running') break
  }
  check('Host 会话移动最终完成', !!final && final.status === 'done', final ? final.status + ' ' + (final.error || '') : 'no record')
  check('Host 移动后 state 里会话归属工作区B',
    (await call(routes, '/workspace-migrator/state', { method: 'GET' })).data.sessions[0].workspaceId === 'ws-b')
  check('Host 移动后文件与缓存就位',
    (await readLogHeader(join(sessionsRoot, projectKeyFor(wsB), encodeSegmentFor(sid), 'session.v4.jsonl.zstd'))).header.cwd === wsB
    && JSON.parse(await readFile(cachePath, 'utf8')).record.identity.cwd === wsB)
  check('Host 移动后注册表归属正确', raw.get('ws-b').sessionIds.includes(sid) && !raw.get('ws-a').sessionIds.includes(sid))
  check('成功后 session-work 记录目录不残留', !(await exists(join(stateDir, 'session-work', moveId))))

  r = await call(routes, '/workspace-migrator/session/dismiss', { headers: SAME_ORIGIN, body: { moveId } })
  check('会话迁移记录可移除', r.status === 200 && r.data.ok === true && r.data.removed === 1, JSON.stringify(r.data))
  r = await call(routes, '/workspace-migrator/state', { method: 'GET' })
  check('移除后 state 的 sessionMoves 为空', r.data.sessionMoves.length === 0)
  dispose()
  await rm(base, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
