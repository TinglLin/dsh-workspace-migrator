/**
 * 会话级迁移端到端自测 —— 全部在临时沙箱里跑，不碰任何真实 DSH 数据。
 *
 * 用假的 sessionPersistence / workspaceRegistry 复刻官方行为：
 *   - sp.list() 每次从磁盘读 header；
 *   - sp.open(id,'write') 在 busy 集合里抛 already owned；
 *   - Workspace 实体提供 attachSession / detachSession / mutate，
 *     sessionIds getter 按「header cwd === workspace path」过滤（candidateMatches）；
 *   - replaceHeaderIndex(headers) 重建 cwd 索引。
 *
 * 运行见同目录 README.md。
 */
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

const LIB = new URL('../lib/', import.meta.url)
const { projectKeyFor, encodeSegmentFor } = await import(new URL('session-paths.js', LIB).href)
const { planSessionMove, runSessionMove, listSessionSummaries } = await import(new URL('session-migrate.js', LIB).href)
const { readLogHeader, scanZstdFrames } = await import(new URL('zstd-frame.js', LIB).href)

const CHECKSUM = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const GEN_RE = /^session(\.v\d+)?\.jsonl(\.zst(d)?)?$/

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
  if (!ok) failures++
}

function buildLog(header, records) {
  const frames = [Buffer.from(JSON.stringify({ type: 'session', ...header }) + '\n', 'utf8')]
  for (const r of records) frames.push(Buffer.from(JSON.stringify(r) + '\n', 'utf8'))
  return Buffer.concat(frames.map((f) => zlib.zstdCompressSync(f, CHECKSUM)))
}

async function makeSp(root, busy = new Set()) {
  return {
    root,
    states: new Map(),
    async list() {
      const out = []
      for (const proj of await readdir(root, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue
        const pdir = join(root, proj.name)
        for (const seg of await readdir(pdir, { withFileTypes: true })) {
          if (!seg.isDirectory()) continue
          const sdir = join(pdir, seg.name)
          const files = (await readdir(sdir)).filter((n) => GEN_RE.test(n))
          if (files.length === 0) continue
          files.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
          const { header } = await readLogHeader(join(sdir, files[0]))
          out.push({ header })
        }
      }
      return out
    },
    async open(sid) {
      if (busy.has(String(sid))) throw new Error(`session ${sid} is already owned by another writer`)
      return { close: async () => {} }
    },
  }
}

function makeReg(defs) {
  const raw = new Map()
  const headers = new Map()
  const entities = new Map()
  for (const d of defs) {
    raw.set(d.id, { id: d.id, title: d.title, path: d.path, sessionIds: [...d.sessionIds], createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:00:00.000Z' })
  }
  function makeEntity(id) {
    return {
      id,
      get title() { return raw.get(id).title },
      get path() { return raw.get(id).path },
      get sessionIds() {
        const r = raw.get(id)
        return r.sessionIds.filter((sid) => headers.get(String(sid)) === r.path)
      },
      async attachSession(sid) {
        const s = String(sid)
        const r = raw.get(id)
        if (!r.sessionIds.includes(s)) {
          const cwd = headers.get(s)
          if (cwd === undefined) throw new Error(`cannot attach session '${s}' to workspace '${r.path}': its stored header carries no cwd`)
          if (cwd !== r.path) throw new Error(`cannot attach session '${s}' to workspace '${r.path}': its cwd resolves to '${cwd}'`)
        }
        const before = [...r.sessionIds]
        const ids = (before.includes(s) ? before : [s, ...before]).filter((x) => headers.get(String(x)) === r.path)
        if (ids.join('|') !== before.join('|')) {
          r.sessionIds = ids
          r.updatedAt = new Date().toISOString()
        }
      },
      async detachSession(sid) {
        const s = String(sid)
        const r = raw.get(id)
        const before = [...r.sessionIds]
        const ids = before.filter((x) => x !== s).filter((x) => headers.get(String(x)) === r.path)
        if (ids.join('|') !== before.join('|')) {
          r.sessionIds = ids
          r.updatedAt = new Date().toISOString()
        }
      },
      async mutate(fn) {
        const r = raw.get(id)
        const current = { ...r, sessionIds: [...r.sessionIds] }
        const next = fn(current)
        const ids = (next.sessionIds || current.sessionIds).filter((x) => headers.get(String(x)) === next.path)
        if (next === current && ids.length === current.sessionIds.length) return
        raw.set(id, { ...r, ...next, id, sessionIds: ids, updatedAt: new Date().toISOString() })
      },
    }
  }
  for (const id of raw.keys()) entities.set(id, makeEntity(id))
  return {
    list: () => [...raw.keys()].map((id) => entities.get(id)),
    get: (id) => entities.get(id) || null,
    replaceHeaderIndex(list) {
      headers.clear()
      for (const h of list) {
        if (h && h.id != null && typeof h.cwd === 'string') headers.set(String(h.id), h.cwd)
      }
    },
    rebuildEntities() { /* 保持实体对象稳定，便于测试注入 */ },
    debug: { raw, headers },
  }
}

function cacheDoc(id, cwd, title) {
  return {
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1000, cwd, isSeeded: false, inheritedEventCount: 0 },
      rows: {
        title: { ver: 1, seq: 2, val: title },
        workingDirectory: { ver: 3, seq: 2, val: cwd },
        forgeWorktree: { ver: 8, seq: 2, val: { request: null, created: null, locked: false, stepping: false, restoring: false, cwd } },
        titleInput: { ver: 3, seq: 1, val: { first: { seq: 1, text: '请在 ' + cwd + ' 里工作' } } },
        turnOutline: { ver: 2, seq: 2, val: { turns: [{ turn: 1, prompt: '在 ' + cwd + ' 检查' }] } },
      },
    },
  }
}

async function sandbox() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-session-')))
  const root = join(base, '.dsh', 'sessions')
  const projcache = join(base, '.dsh', 'storages', 'session_projcache', 'sessions')
  const src = join(base, 'src-ws')
  const target = join(src, 'dsh-workbench') // 目标工作区嵌套在父工作区目录里，复刻真实场景
  const orphan = join(base, 'orphan-dir')
  await mkdir(root, { recursive: true })
  await mkdir(projcache, { recursive: true })
  await mkdir(target, { recursive: true })
  await mkdir(orphan, { recursive: true })
  await writeFile(join(src, 'file.txt'), 'hello')
  await writeFile(join(target, 'inner.txt'), 'inner')

  const sessions = [
    { id: 'session-aaaa', cwd: src, parentSession: null, title: '会话A' },
    { id: 'session-bbbb', cwd: src, parentSession: null, title: '会话B' },
    { id: 'session-cccc', cwd: target, parentSession: null, title: '会话C' },
    { id: 'session-dddd', cwd: orphan, parentSession: null, title: '孤儿会话D' },
    { id: 'session-eeee', cwd: src, parentSession: 'session-aaaa', title: '子会话E' },
  ]
  const originals = new Map()
  const caches = new Map()
  for (const s of sessions) {
    const dir = join(root, projectKeyFor(s.cwd), encodeSegmentFor(s.id))
    await mkdir(dir, { recursive: true })
    const buf = buildLog(
      { id: s.id, cwd: s.cwd, parentSession: s.parentSession, createdAt: '2026-12-16T00:00:00.000Z' },
      [{ type: 'message', role: 'user', text: 'hi' }, { type: 'message', role: 'assistant', text: 'yo' }],
    )
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), buf)
    originals.set(s.id, buf)
    const raw = JSON.stringify(cacheDoc(s.id, s.cwd, s.title))
    caches.set(s.id, raw)
    await writeFile(join(projcache, `${s.id}.json`), raw)
  }

  const reg = makeReg([
    { id: 'ws-src', title: '父工作区', path: src, sessionIds: ['session-aaaa', 'session-bbbb'] },
    { id: 'ws-target', title: 'dsh-workbench', path: target, sessionIds: ['session-cccc'] },
  ])
  reg.replaceHeaderIndex(sessions.map((s) => ({ id: s.id, cwd: s.cwd })))
  return { base, root, projcache, src, target, orphan, sessions, originals, caches, reg }
}

let recordSeq = 0
function newSessionRecord(sessionId, targetWorkspaceId) {
  recordSeq++
  return {
    id: 'sm-rec-' + recordSeq,
    kind: 'session',
    status: 'running',
    sessionId,
    targetWorkspaceId,
    notes: [],
    error: null,
  }
}

const exists = (p) => stat(p).then(() => true, () => false)
const readCache = async (sb, id) => JSON.parse(await readFile(join(sb.projcache, id + '.json'), 'utf8'))
const readHeaderAt = async (path) => (await readLogHeader(path)).header

/* ===== 场景 1：只读预检 + 会话列表摘要 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  const oldDir = join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-aaaa'))
  const newDir = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))

  const plan = await planSessionMove({ sp, reg, sessionId: 'session-aaaa', targetWorkspaceId: 'ws-target' })
  check('预检：旧 cwd / 新 cwd 正确', plan.oldCwd === sb.src && plan.newCwd === sb.target, plan.oldCwd + ' -> ' + plan.newCwd)
  check('预检：识别旧工作区与目标工作区', plan.oldWorkspace && plan.oldWorkspace.id === 'ws-src' && plan.targetWorkspace.id === 'ws-target')
  check('预检：可定位且不冲突', plan.locatable === true && plan.targetDirExists === false && plan.targetDir === newDir, String(plan.targetDir))
  check('预检：提示只移动本会话（有 1 个直接子会话）', plan.childSessionCount === 1 && plan.warnings.some((w) => w.includes('子会话')), JSON.stringify(plan.warnings))
  check('预检：未移动任何文件或数据',
    (await exists(oldDir)) && !(await exists(newDir))
    && (await readHeaderAt(join(oldDir, 'session.v4.jsonl.zstd'))).cwd === sb.src
    && JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-aaaa', 'session-bbbb'])
    && JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-cccc'])
    && await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === sb.caches.get('session-aaaa'))

  const summaries = await listSessionSummaries({ sp, reg })
  const byId = new Map(summaries.map((s) => [s.id, s]))
  check('摘要：包含全部 5 个会话', summaries.length === 5, String(summaries.length))
  check('摘要：标题来自投影缓存', byId.get('session-aaaa').title === '会话A' && byId.get('session-cccc').title === '会话C')
  check('摘要：工作区归属按 cwd 精确匹配',
    byId.get('session-aaaa').workspaceId === 'ws-src' && byId.get('session-cccc').workspaceId === 'ws-target'
    && byId.get('session-dddd').workspaceId === null)
  check('摘要：标记子会话与归档状态', byId.get('session-eeee').parentSession === 'session-aaaa' && byId.get('session-aaaa').archived === false)
  check('摘要：正常归属的会话 needsRepair=false', byId.get('session-aaaa').needsRepair === false && byId.get('session-dddd').needsRepair === false)

  let code = null
  try { await planSessionMove({ sp, reg, sessionId: 'no-such', targetWorkspaceId: 'ws-target' }) } catch (e) { code = e.code }
  check('预检：会话不存在报 WM_SESSION_NOT_FOUND', code === 'WM_SESSION_NOT_FOUND', String(code))
  code = null
  try { await planSessionMove({ sp, reg, sessionId: 'session-aaaa', targetWorkspaceId: 'no-such' }) } catch (e) { code = e.code }
  check('预检：目标工作区不存在报 WM_WORKSPACE_NOT_FOUND', code === 'WM_WORKSPACE_NOT_FOUND', String(code))
  code = null
  try { await planSessionMove({ sp, reg, sessionId: '', targetWorkspaceId: 'ws-target' }) } catch (e) { code = e.code }
  check('预检：缺少 sessionId 报 WM_BAD_INPUT', code === 'WM_BAD_INPUT', String(code))

  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 2：正常移动一个会话，验证磁盘/缓存/注册表/其他会话 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  const workDir = join(sb.base, 'session-work', 'sm-rec-a')
  const record = newSessionRecord('session-aaaa', 'ws-target')
  const original = sb.originals.get('session-aaaa')
  const originalFrames = scanZstdFrames(original).frames
  const cacheBefore = JSON.parse(sb.caches.get('session-aaaa'))
  const otherCacheBefore = sb.caches.get('session-bbbb')

  const res = await runSessionMove({ sp, reg, record, workDir, persist: async () => {}, liveStore: null })
  check('移动成功', record.status === 'done' && res.ok === true && record.error == null, `${record.status} ${record.error || ''}`)
  check('记录写入旧/新工作区与会话标题',
    record.oldWorkspaceId === 'ws-src' && record.targetWorkspaceId === 'ws-target'
    && record.oldWorkspaceTitle === '父工作区' && record.targetWorkspaceTitle === 'dsh-workbench'
    && record.sessionTitle === '会话A' && record.sessionId === 'session-aaaa')

  const newDir = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))
  const oldDir = join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-aaaa'))
  check('会话目录落到新 projectKey 下', await exists(newDir) && !(await exists(oldDir)), newDir)
  const after = await readFile(join(newDir, 'session.v4.jsonl.zstd'))
  const afterFrames = scanZstdFrames(after).frames
  const afterHeader = (await readLogHeader(join(newDir, 'session.v4.jsonl.zstd'))).header
  check('会话头 cwd 已改写为目标工作区', afterHeader.cwd === sb.target, afterHeader.cwd)
  check('帧数不变', afterFrames.length === originalFrames.length, `${originalFrames.length} -> ${afterFrames.length}`)
  check('frame0 之外字节逐位不变', original.subarray(originalFrames[0].end).equals(after.subarray(afterFrames[0].end)))
  check('会话 id / parentSession 等其它 header 字段不变',
    afterHeader.id === 'session-aaaa' && afterHeader.createdAt === '2026-12-16T00:00:00.000Z')

  const cacheAfter = await readCache(sb, 'session-aaaa')
  check('投影缓存 identity.cwd 已同步', cacheAfter.record.identity.cwd === sb.target, cacheAfter.record.identity.cwd)
  check('投影缓存 workingDirectory 已同步', cacheAfter.record.rows.workingDirectory.val === sb.target)
  check('投影缓存 forgeWorktree.cwd 已同步', cacheAfter.record.rows.forgeWorktree.val.cwd === sb.target)
  check('投影缓存标题保持不变', cacheAfter.record.rows.title.val === '会话A')
  check('投影缓存中的历史文本不被改写（titleInput / turnOutline）',
    cacheAfter.record.rows.titleInput.val.first.text === cacheBefore.record.rows.titleInput.val.first.text
    && cacheAfter.record.rows.turnOutline.val.turns[0].prompt === cacheBefore.record.rows.turnOutline.val.turns[0].prompt)
  check('其他会话的投影缓存未被改动', await readFile(join(sb.projcache, 'session-bbbb.json'), 'utf8') === otherCacheBefore)

  check('原工作区不再计入该会话，保留其他会话',
    JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-bbbb']),
    JSON.stringify(reg.get('ws-src').sessionIds))
  check('目标工作区计入该会话且保留原有会话',
    JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-aaaa', 'session-cccc']),
    JSON.stringify(reg.get('ws-target').sessionIds))
  check('只移动了一个会话（其他会话仍原位）',
    (await readHeaderAt(join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-bbbb'), 'session.v4.jsonl.zstd'))).cwd === sb.src
    && (await readHeaderAt(join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-cccc'), 'session.v4.jsonl.zstd'))).cwd === sb.target
    && (await readHeaderAt(join(sb.root, projectKeyFor(sb.orphan), encodeSegmentFor('session-dddd'), 'session.v4.jsonl.zstd'))).cwd === sb.orphan)
  check('成功后本次 session-work 记录目录已清掉', !(await exists(workDir)), workDir)

  const summaries = await listSessionSummaries({ sp, reg })
  const moved = summaries.find((s) => s.id === 'session-aaaa')
  check('摘要里该会话现在归属 dsh-workbench', moved.workspaceId === 'ws-target' && moved.workspaceTitle === 'dsh-workbench', JSON.stringify(moved))

  // 幂等：已经属于目标工作区，不再改动任何东西
  const plan2 = await planSessionMove({ sp, reg, sessionId: 'session-aaaa', targetWorkspaceId: 'ws-target' })
  check('已在目标工作区时预检标记 alreadyAtTarget 且无需修复', plan2.alreadyAtTarget === true && plan2.needsRepair === false)
  const rec2 = newSessionRecord('session-aaaa', 'ws-target')
  const res2 = await runSessionMove({ sp, reg, record: rec2, workDir: join(sb.base, 'session-work', 'sm-rec-idem'), persist: async () => {}, liveStore: null })
  check('重复移动是幂等 no-op', res2.ok === true && res2.noop === true && rec2.status === 'done' && !(await exists(join(sb.base, 'session-work', 'sm-rec-idem'))))
  check('no-op 不改变会话日志与缓存', (await readFile(join(newDir, 'session.v4.jsonl.zstd'))).equals(after)
    && await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === JSON.stringify(cacheAfter))
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 3：会话被占用 → 排队到重启 / 整体拒绝；重启后续跑 ===== */
{
  const sb = await sandbox()
  const busy = new Set(['session-aaaa'])
  const sp = await makeSp(sb.root, busy)
  const reg = sb.reg
  const oldDir = join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-aaaa'))
  const newDir = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))
  const record = newSessionRecord('session-aaaa', 'ws-target')
  const res = await runSessionMove({ sp, reg, record, workDir: join(sb.base, 'session-work', 'q1'), persist: async () => {}, liveStore: null, options: { queueIfBusy: true } })
  check('占用时排队到重启', record.status === 'pending-restart' && res.queued === true && record.notes.some((n) => n.includes('排队')))
  check('排队时未移动任何东西',
    (await exists(oldDir)) && !(await exists(newDir))
    && (await readHeaderAt(join(oldDir, 'session.v4.jsonl.zstd'))).cwd === sb.src
    && JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-aaaa', 'session-bbbb'])
    && JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-cccc'])
    && await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === sb.caches.get('session-aaaa'))

  const record2 = newSessionRecord('session-aaaa', 'ws-target')
  let code = null
  try { await runSessionMove({ sp, reg, record: record2, workDir: join(sb.base, 'session-work', 'q2'), persist: async () => {}, liveStore: null }) } catch (e) { code = e.code }
  check('不排队时拒绝并标失败', code === 'WM_SESSION_BUSY' && record2.status === 'failed', `${code} ${record2.status}`)
  check('拒绝时不改动数据', (await exists(oldDir)) && !(await exists(newDir)))

  // 模拟重启后恢复：占用释放，对 pending-restart 记录再次执行
  busy.delete('session-aaaa')
  const res3 = await runSessionMove({ sp, reg, record, workDir: join(sb.base, 'session-work', 'q1'), persist: async () => {}, liveStore: null, options: { queueIfBusy: true } })
  check('重启后续跑完成', record.status === 'done' && res3.ok === true, record.status + ' ' + (record.error || ''))
  check('续跑后会话落在目标工作区', (await exists(newDir)) && !(await exists(oldDir)) && reg.get('ws-target').sessionIds.includes('session-aaaa'))
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 4：目标位置已有同名会话目录 → 拒绝且不误删 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  const blocker = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))
  await mkdir(blocker, { recursive: true })
  await writeFile(join(blocker, 'occupied.txt'), 'do not touch')
  const plan = await planSessionMove({ sp, reg, sessionId: 'session-aaaa', targetWorkspaceId: 'ws-target' })
  check('预检：目标同名目录被标出', plan.targetDirExists === true && plan.warnings.some((w) => w.includes('已存在同名会话目录')))
  const workDir = join(sb.base, 'session-work', 'conflict')
  const record = newSessionRecord('session-aaaa', 'ws-target')
  let code = null
  try { await runSessionMove({ sp, reg, record, workDir, persist: async () => {}, liveStore: null }) } catch (e) { code = e.code }
  check('目标同名目录时拒绝（WM_TARGET_EXISTS）', code === 'WM_TARGET_EXISTS', String(code))
  check('拒绝后预置目录未被误删', await exists(join(blocker, 'occupied.txt')))
  const oldDir = join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-aaaa'))
  check('拒绝后原会话仍在原位且 cwd 未变',
    (await readHeaderAt(join(oldDir, 'session.v4.jsonl.zstd'))).cwd === sb.src
    && JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-aaaa', 'session-bbbb']))
  check('拒绝后投影缓存未变', await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === sb.caches.get('session-aaaa'))
  check('拒绝后 workDir 不残留', !(await exists(workDir)), workDir)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 5：attach 阶段失败 → 文件/缓存/旧归属全部回滚 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  reg.get('ws-target').attachSession = async () => { throw new Error('注入的 attach 失败') }
  const workDir = join(sb.base, 'session-work', 'rollback-attach')
  const record = newSessionRecord('session-aaaa', 'ws-target')
  let err = null
  try { await runSessionMove({ sp, reg, record, workDir, persist: async () => {}, liveStore: null }) } catch (e) { err = e }
  check('attach 失败被上报且记录标 failed',
    record.status === 'failed' && /注入的 attach 失败/.test(String((err && err.message) || record.error)), `${record.status} ${record.error}`)
  const oldDir = join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-aaaa'))
  const newDir = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))
  check('回滚后会话回到原目录且 cwd 未变',
    (await exists(oldDir)) && !(await exists(newDir))
    && (await readHeaderAt(join(oldDir, 'session.v4.jsonl.zstd'))).cwd === sb.src)
  check('回滚后会话日志逐字节还原', (await readFile(join(oldDir, 'session.v4.jsonl.zstd'))).equals(sb.originals.get('session-aaaa')))
  check('回滚后投影缓存逐字节还原', await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === sb.caches.get('session-aaaa'))
  check('回滚后注册表旧归属已恢复、目标未计入',
    JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-aaaa', 'session-bbbb'])
    && JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-cccc']),
    `src=${JSON.stringify(reg.get('ws-src').sessionIds)} target=${JSON.stringify(reg.get('ws-target').sessionIds)}`)
  check('回滚后 workDir 不残留', !(await exists(workDir)), workDir)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 6：replaceHeaderIndex 阶段失败 → 同样完整回滚 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  const originalReplace = reg.replaceHeaderIndex.bind(reg)
  let armed = true
  reg.replaceHeaderIndex = async (headers) => {
    if (armed) { armed = false; throw new Error('注入的注册表索引失败') }
    return originalReplace(headers)
  }
  const workDir = join(sb.base, 'session-work', 'rollback-index')
  const record = newSessionRecord('session-aaaa', 'ws-target')
  let err = null
  try { await runSessionMove({ sp, reg, record, workDir, persist: async () => {}, liveStore: null }) } catch (e) { err = e }
  check('replaceHeaderIndex 失败被上报', record.status === 'failed' && /注入的注册表索引失败/.test(String((err && err.message) || '')))
  const oldDir = join(sb.root, projectKeyFor(sb.src), encodeSegmentFor('session-aaaa'))
  const newDir = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))
  check('索引失败后会话回到原目录',
    (await exists(oldDir)) && !(await exists(newDir)) && (await readHeaderAt(join(oldDir, 'session.v4.jsonl.zstd'))).cwd === sb.src)
  check('索引失败后缓存还原', await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === sb.caches.get('session-aaaa'))
  check('索引失败后旧工作区仍计入该会话',
    JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-aaaa', 'session-bbbb'])
    && JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-cccc']))
  check('索引失败后 workDir 不残留', !(await exists(workDir)), workDir)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 7：上次中断后「会话已在目标路径但归属缺失」→ 预检识别并可修复 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  // 正常移动一次，然后把注册表改回「中断后的状态」：旧工作区仍有陈旧记账，目标没有计入。
  const first = newSessionRecord('session-aaaa', 'ws-target')
  await runSessionMove({ sp, reg, record: first, workDir: join(sb.base, 'session-work', 'first'), persist: async () => {}, liveStore: null })
  const raw = reg.debug.raw
  raw.get('ws-target').sessionIds = raw.get('ws-target').sessionIds.filter((x) => x !== 'session-aaaa')
  raw.get('ws-src').sessionIds = ['session-aaaa', 'session-bbbb']
  const movedDir = join(sb.root, projectKeyFor(sb.target), encodeSegmentFor('session-aaaa'))
  const bytesBefore = await readFile(join(movedDir, 'session.v4.jsonl.zstd'))
  const cacheBefore = await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8')

  const plan = await planSessionMove({ sp, reg, sessionId: 'session-aaaa', targetWorkspaceId: 'ws-target' })
  check('中断状态预检：已位于目标路径但需修复归属', plan.alreadyAtTarget === true && plan.needsRepair === true, `already=${plan.alreadyAtTarget} repair=${plan.needsRepair}`)
  check('中断状态预检提示只修复归属', plan.warnings.some((w) => w.includes('只修复归属')))
  check('修复前注册表确实缺归属', !reg.get('ws-target').sessionIds.includes('session-aaaa'))
  const preSummary = (await listSessionSummaries({ sp, reg })).find((s) => s.id === 'session-aaaa')
  check('中断状态摘要标记 needsRepair（UI 可据此允许选择当前工作区修复）',
    preSummary.needsRepair === true && preSummary.workspaceId === 'ws-target', JSON.stringify(preSummary))

  const repair = newSessionRecord('session-aaaa', 'ws-target')
  const res = await runSessionMove({ sp, reg, record: repair, workDir: join(sb.base, 'session-work', 'repair'), persist: async () => {}, liveStore: null })
  check('归属修复成功', repair.status === 'done' && res.ok === true && repair.needsRepair === true, repair.status + ' ' + (repair.error || ''))
  check('修复后目标工作区计入该会话', JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-aaaa', 'session-cccc']), JSON.stringify(reg.get('ws-target').sessionIds))
  check('修复后旧工作区的陈旧记账被清掉', JSON.stringify(reg.debug.raw.get('ws-src').sessionIds) === JSON.stringify(['session-bbbb']), JSON.stringify(reg.debug.raw.get('ws-src').sessionIds))
  check('修复不重写日志与缓存',
    (await readFile(join(movedDir, 'session.v4.jsonl.zstd'))).equals(bytesBefore)
    && await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8') === cacheBefore)
  const planAfter = await planSessionMove({ sp, reg, sessionId: 'session-aaaa', targetWorkspaceId: 'ws-target' })
  check('修复后再预检为已属于目标', planAfter.alreadyAtTarget === true && planAfter.needsRepair === false)
  check('修复后摘要 needsRepair=false',
    (await listSessionSummaries({ sp, reg })).find((s) => s.id === 'session-aaaa').needsRepair === false)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 8：未分组（无归属）会话移动到工作区；旧空 projectKey 目录被清理 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  const plan = await planSessionMove({ sp, reg, sessionId: 'session-dddd', targetWorkspaceId: 'ws-target' })
  check('预检：未分组会话没有旧工作区', plan.oldWorkspace === null && plan.oldCwd === sb.orphan && plan.newCwd === sb.target)
  const rec = newSessionRecord('session-dddd', 'ws-target')
  await runSessionMove({ sp, reg, record: rec, workDir: join(sb.base, 'session-work', 'orphan'), persist: async () => {}, liveStore: null })
  check('未分组会话移动成功', rec.status === 'done', rec.status + ' ' + (rec.error || ''))
  check('未分组会话的目标归属写入目标工作区', reg.get('ws-target').sessionIds.includes('session-dddd'))
  check('旧 projectKey 目录被搬空后已删除', !(await exists(join(sb.root, projectKeyFor(sb.orphan)))))
  const cache = await readCache(sb, 'session-dddd')
  check('未分组会话缓存 cwd 同步', cache.record.identity.cwd === sb.target && cache.record.rows.workingDirectory.val === sb.target)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 9：实体没有 attachSession/detachSession 时回退 mutate 仍可工作 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const reg = sb.reg
  for (const w of reg.list()) { delete w.attachSession; delete w.detachSession }
  const rec = newSessionRecord('session-aaaa', 'ws-target')
  let err = null
  try { await runSessionMove({ sp, reg, record: rec, workDir: join(sb.base, 'session-work', 'fallback'), persist: async () => {}, liveStore: null }) } catch (e) { err = e }
  check('无 attachSession 时回退 mutate 完成移动', rec.status === 'done' && !err, String(err && err.message))
  check('回退 mutate 后归属正确',
    JSON.stringify(reg.get('ws-target').sessionIds) === JSON.stringify(['session-aaaa', 'session-cccc'])
    && JSON.stringify(reg.get('ws-src').sessionIds) === JSON.stringify(['session-bbbb']))
  await rm(sb.base, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
