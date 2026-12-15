/**
 * Host 半（HTTP 接口）自测：写接口同源校验 + 崩溃遗留状态收敛。
 * 全部在临时目录里跑，不碰任何真实 DSH 数据。
 *
 * 运行见同目录 README.md。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LIB = new URL('../plugin/lib/', import.meta.url)
const { apply } = await import(new URL('host.js', LIB).href)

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

async function boot(stateDir, config = {}) {
  const routes = new Map()
  const ctx = {
    sessionPersistence: {
      root: join(stateDir, 'sessions'),
      states: new Map(),
      async list() { return [] },
      async open() { return { close: async () => {} } },
    },
    workspaceRegistry: {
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

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
