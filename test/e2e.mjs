/**
 * 迁移引擎端到端自测 —— 全部在临时沙箱里跑，不碰任何真实 DSH 数据。
 *
 * 语义：落点 = 目标目录 / 落地文件夹名（源目录整体搬进去）。
 *
 * 用假的 sessionPersistence / workspaceRegistry 复刻官方行为：
 *   - sp.list() 从磁盘读 header（所以搬完必须真的落盘才算通过）
 *   - sp.open(id,'write') 抛 "already owned" 模拟会话被占用
 *   - 实体 mutate() 复刻官方「按 cwd 裁剪 sessionIds」规则（用来验证先搬会话再改 path）
 *
 * 运行见同目录 README.md。
 */
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

const LIB = new URL('../plugin/lib/', import.meta.url)
const { projectKeyFor, encodeSegmentFor, generationVersionOf } = await import(new URL('session-paths.js', LIB).href)
const { runMigration, planMigration, deleteSource } = await import(new URL('migrate.js', LIB).href)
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
          files.sort((a, b) => generationVersionOf(b) - generationVersionOf(a))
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
  const entities = new Map()
  let headerIndex = new Map()
  for (const d of defs) {
    const ent = {
      id: d.id,
      title: d.title,
      sessionIds: [...d.sessionIds],
      _path: d.path,
      get path() { return this._path },
      async mutate(fn) {
        const current = { id: this.id, title: this.title, path: this._path, sessionIds: [...this.sessionIds] }
        const next = fn(current)
        this._path = next.path
        // 复刻官方裁剪：只保留 cwd 仍等于新 path 的会话
        this.sessionIds = (next.sessionIds || this.sessionIds).filter((id) => headerIndex.get(String(id)) === next.path)
        return this
      },
    }
    entities.set(d.id, ent)
  }
  return {
    list: () => [...entities.values()],
    get: (id) => entities.get(id) || null,
    replaceHeaderIndex(headers) { headerIndex = new Map(headers.map((h) => [String(h.id), h.cwd])) },
    rebuildEntities() {},
  }
}

async function sandbox() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wm-test-')))
  const root = join(base, '.dsh', 'sessions')
  const projcache = join(base, '.dsh', 'storages', 'session_projcache', 'sessions')
  const src = join(base, 'src-ws')
  const child = join(src, 'child')
  const other = join(base, 'other-ws')
  const targetDir = join(base, 'target-dir')
  await mkdir(root, { recursive: true })
  await mkdir(projcache, { recursive: true })
  await mkdir(child, { recursive: true })
  await mkdir(other, { recursive: true })
  await mkdir(targetDir, { recursive: true })
  await writeFile(join(src, 'file.txt'), 'hello')
  await writeFile(join(child, 'inner.txt'), 'inner')
  // 目标目录里先放一个无关的同级内容（验证「目标目录可以非空」）
  await writeFile(join(targetDir, 'sibling.txt'), 'keep me')

  const sessions = [
    { id: 'session-aaaa', cwd: src, parentSession: null },
    { id: 'session-bbbb', cwd: child, parentSession: null },
    { id: '11111111-2222-3333-4444-555555555555', cwd: src, parentSession: 'session-aaaa' },
    { id: 'session-zzzz', cwd: other, parentSession: null },
  ]
  const originals = new Map()
  for (const s of sessions) {
    const dir = join(root, projectKeyFor(s.cwd), encodeSegmentFor(s.id))
    await mkdir(dir, { recursive: true })
    const buf = buildLog(
      { id: s.id, cwd: s.cwd, parentSession: s.parentSession, createdAt: '2026-12-14T00:00:00.000Z' },
      [{ type: 'message', role: 'user', text: 'hi' }, { type: 'message', role: 'assistant', text: 'yo' }],
    )
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), buf)
    originals.set(s.id, buf)
    await writeFile(join(projcache, `${s.id}.json`), JSON.stringify({
      identity: { id: s.id, cwd: s.cwd },
      workingDirectory: s.cwd,
      title: 'T-' + s.id,
    }))
  }

  const reg = makeReg([
    { id: 'ws-main', title: '主工作区', path: src, sessionIds: ['session-aaaa', '11111111-2222-3333-4444-555555555555'] },
    { id: 'ws-child', title: '子工作区', path: child, sessionIds: ['session-bbbb'] },
    { id: 'ws-other', title: '无关工作区', path: other, sessionIds: ['session-zzzz'] },
  ])

  return { base, root, projcache, src, child, other, targetDir, sessions, originals, reg }
}

function newRecord(sourcePath, targetPath, folderName) {
  return {
    id: 'rec-1', status: 'running', sourcePath, targetPath, folderName,
    workspaceIds: [], workspaces: [], sessionIds: [], notes: [],
    progress: { phase: 'init' }, copied: false, error: null,
  }
}

const exists = (p) => stat(p).then(() => true, () => false)

/* ===== 场景 1：目标目录已存在且非空，落点新建（最初实测的场景） ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const dest = join(sb.targetDir, 'src-ws')
  const record = newRecord(sb.src, sb.targetDir, 'src-ws')
  const persist = async () => {}

  const plan = await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: sb.targetDir, folderName: 'src-ws' })
  check('预检：落点 = 目标目录\\落地文件夹名', plan.destPath === dest, plan.destPath)
  check('预检：目标目录非空也被接受', plan.targetExists === true && plan.destExists === false)
  check('预检：识别出 2 个工作区 + 3 个会话', plan.workspaces.length === 2 && plan.sessions.length === 3,
    `ws=${plan.workspaces.length} sessions=${plan.sessions.length}`)
  check('预检：工作区新路径指向落点',
    plan.workspaces.every((w) => w.newPath === dest || w.newPath === join(dest, 'child')),
    JSON.stringify(plan.workspaces.map((w) => w.newPath)))

  const result = await runMigration({ sp, reg: sb.reg, record, workDir: join(sb.base, 'work'), persist, liveStore: null })
  check('迁移成功', record.status === 'done' && result.ok === true, `status=${record.status} err=${record.error || ''}`)
  check('记录里写入了落点', record.destPath === dest && record.folderName === 'src-ws')

  check('源目录文件保留（复制迁移）', await exists(join(sb.src, 'file.txt')))
  check('落点拿到整个工作区内容', await exists(join(dest, 'file.txt')) && await exists(join(dest, 'child', 'inner.txt')))
  check('目标目录里的无关同级内容未被改动', await exists(join(sb.targetDir, 'sibling.txt')))

  for (const s of sb.sessions.slice(0, 3)) {
    const newCwd = s.cwd === sb.src ? dest : join(dest, 'child')
    const dir = join(sb.root, projectKeyFor(newCwd), encodeSegmentFor(s.id))
    if (!(await exists(dir))) { check(`会话 ${s.id} 落到新 projectKey`, false, dir); continue }
    const buf = await readFile(join(dir, 'session.v4.jsonl.zstd'))
    const { header } = await readLogHeader(join(dir, 'session.v4.jsonl.zstd'))
    const before = scanZstdFrames(sb.originals.get(s.id)).frames
    const after = scanZstdFrames(buf).frames
    check(`会话 ${s.id} cwd 已改写为落点`, header.cwd === newCwd, header.cwd)
    check(`会话 ${s.id} 帧数不变`, before.length === after.length, `${before.length}->${after.length}`)
    check(`会话 ${s.id} frame0 之外字节不变`,
      sb.originals.get(s.id).subarray(before[0].end).equals(buf.subarray(after[0].end)))
    check(`会话 ${s.id} 旧目录已移出 sessions 根`,
      !(await exists(join(sb.root, projectKeyFor(s.cwd), encodeSegmentFor(s.id)))))
  }

  const cache = JSON.parse(await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8'))
  check('投影缓存路径已同步到落点', cache.identity.cwd === dest && cache.workingDirectory === dest, JSON.stringify(cache.identity))

  const main = sb.reg.get('ws-main')
  const childWs = sb.reg.get('ws-child')
  const otherWs = sb.reg.get('ws-other')
  check('主工作区路径已更新为落点', main.path === dest, main.path)
  check('子工作区路径已更新', childWs.path === join(dest, 'child'), childWs.path)
  check('会话未被裁剪（先搬会话再改 path）',
    main.sessionIds.length === 2 && childWs.sessionIds.length === 1,
    `main=${JSON.stringify(main.sessionIds)} child=${JSON.stringify(childWs.sessionIds)}`)
  check('无关工作区未受影响', otherWs.path === sb.other && otherWs.sessionIds.length === 1)

  let refused = false
  try { await deleteSource({ sp, record: { ...record, status: 'failed' } }) } catch (e) { refused = e.code === 'WM_NOT_DONE' }
  check('非 done 状态拒绝删除原工作区', refused)
  const del = await deleteSource({ sp, record })
  check('删除原工作区成功（落点保留）', del.ok === true && record.status === 'source-deleted'
    && !(await exists(sb.src)) && (await exists(join(dest, 'file.txt'))))

  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 2：自定义落地名 + 落点已存在且为空 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const dest = join(sb.targetDir, '测试用工作区')
  await mkdir(dest, { recursive: true })
  const record = newRecord(sb.src, sb.targetDir, '测试用工作区')
  await runMigration({ sp, reg: sb.reg, record, workDir: join(sb.base, 'work'), persist: async () => {}, liveStore: null })
  check('自定义落地名生效', record.status === 'done' && record.destPath === dest, `${record.status} ${record.destPath}`)
  check('自定义落点拿到内容', await exists(join(dest, 'file.txt')))
  check('会话 cwd 指向自定义落点', sb.reg.get('ws-main').path === dest)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 3：落点已存在且非空 → 拒绝且什么都不动 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const dest = join(sb.targetDir, 'src-ws')
  await mkdir(dest, { recursive: true })
  await writeFile(join(dest, 'occupied.txt'), 'x')
  const record = newRecord(sb.src, sb.targetDir, 'src-ws')
  let code = null
  try {
    await runMigration({ sp, reg: sb.reg, record, workDir: join(sb.base, 'work'), persist: async () => {} })
  } catch (e) { code = e.code }
  check('非空落点被拒绝', code === 'WM_DEST_NOT_EMPTY', String(code))
  check('非空落点场景未搬动任何东西', sb.reg.get('ws-main').path === sb.src
    && (await exists(join(sb.src, 'file.txt'))) && !(await exists(join(dest, 'file.txt'))))
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 4：落点=源 / 目标在源内部 / 非法落地名 / 落点撞上另一个工作区 / 目标目录不存在 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)

  let code = null
  try { await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: sb.base, folderName: 'src-ws' }) } catch (e) { code = e.code }
  check('落点与源相同被拒绝', code === 'WM_SAME_PATH', String(code))

  code = null
  try { await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: join(sb.src, 'inner'), folderName: 'x' }) } catch (e) { code = e.code }
  check('目标位于源内部被拒绝', code === 'WM_TARGET_INSIDE', String(code))

  code = null
  try { await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: sb.targetDir, folderName: 'a/b' }) } catch (e) { code = e.code }
  check('非法落地名（含分隔符）被拒绝', code === 'WM_BAD_FOLDER_NAME', String(code))

  code = null
  try { await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: sb.targetDir, folderName: '..' }) } catch (e) { code = e.code }
  check('非法落地名（..）被拒绝', code === 'WM_BAD_FOLDER_NAME', String(code))

  code = null
  try { await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: sb.base, folderName: 'other-ws' }) } catch (e) { code = e.code }
  check('落点撞上另一个已注册工作区被拒绝', code === 'WM_DEST_IS_WORKSPACE', String(code))

  const newParent = join(sb.base, 'new-parent')
  const plan = await planMigration({ sp, reg: sb.reg, sourcePath: sb.src, targetPath: newParent, folderName: 'src-ws' })
  check('目标目录不存在时给出新建提示', plan.targetExists === false && plan.warnings.some((w) => w.includes('自动新建')))
  const record = newRecord(sb.src, newParent, 'src-ws')
  await runMigration({ sp, reg: sb.reg, record, workDir: join(sb.base, 'work'), persist: async () => {}, liveStore: null })
  check('目标目录不存在时迁移成功', record.status === 'done' && (await exists(join(newParent, 'src-ws', 'file.txt'))), record.status)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 5：会话被占用 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root, new Set(['session-aaaa']))
  const record = newRecord(sb.src, sb.targetDir, 'src-ws')
  const res = await runMigration({
    sp, reg: sb.reg, record, workDir: join(sb.base, 'work'), persist: async () => {},
    options: { queueIfBusy: true },
  })
  check('占用时排队到重启', record.status === 'pending-restart' && res.queued === true, record.status)
  check('排队时未创建落点', !(await exists(join(sb.targetDir, 'src-ws'))))

  const record2 = newRecord(sb.src, sb.targetDir, 'src-ws')
  let code = null
  try {
    await runMigration({ sp, reg: sb.reg, record: record2, workDir: join(sb.base, 'work'), persist: async () => {} })
  } catch (e) { code = e.code }
  check('不排队时整体拒绝', code === 'WM_SESSION_BUSY' && record2.status === 'failed', String(code))
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 6：搬运会话阶段失败 → 会话原位、落点清空、work 目录不残留 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const dest = join(sb.targetDir, 'src-ws')
  // 在新 projectKey 目录里预置一个同名非空会话目录，让该会话落位失败
  const blocker = join(sb.root, projectKeyFor(dest), encodeSegmentFor('session-aaaa'))
  await mkdir(blocker, { recursive: true })
  await writeFile(join(blocker, 'occupied.txt'), 'x')

  const workDir = join(sb.base, 'work')
  const record = newRecord(sb.src, sb.targetDir, 'src-ws')
  let code = null
  try {
    await runMigration({ sp, reg: sb.reg, record, workDir, persist: async () => {}, liveStore: null })
  } catch (e) { code = e.code }

  check('目标位置已有同名会话目录时拒绝搬运', record.status === 'failed' && code === 'WM_TARGET_EXISTS', `${record.status} ${code}`)
  check('失败后落点被清掉', !(await exists(dest)), dest)
  check('失败后 work 目录不残留', !(await exists(workDir)), workDir)
  check('目标目录里的无关同级内容仍在', await exists(join(sb.targetDir, 'sibling.txt')))
  check('失败后注册表路径未被改动',
    sb.reg.get('ws-main').path === sb.src && sb.reg.get('ws-child').path === sb.child)
  check('预置的阻塞目录未被误删', await exists(join(blocker, 'occupied.txt')))

  for (const s of sb.sessions.slice(0, 3)) {
    const dir = join(sb.root, projectKeyFor(s.cwd), encodeSegmentFor(s.id))
    const ok = await exists(dir)
    const { header } = ok ? await readLogHeader(join(dir, 'session.v4.jsonl.zstd')) : { header: {} }
    check(`失败后会话 ${s.id} 回到原位且 cwd 未变`, ok && header.cwd === s.cwd, `${ok} ${header.cwd}`)
  }
  const cache = JSON.parse(await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8'))
  check('失败后投影缓存未被改动', cache.identity.cwd === sb.src, cache.identity.cwd)
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 7：注册表阶段失败 → 已搬走的会话全部回滚 + 缓存还原 + 无残留 ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const dest = join(sb.targetDir, 'src-ws')
  let armed = true
  const reg = {
    list: () => sb.reg.list(),
    get: (id) => sb.reg.get(id),
    rebuildEntities() {},
    replaceHeaderIndex(headers) {
      if (armed) { armed = false; throw new Error('注入的注册表失败') }
      return sb.reg.replaceHeaderIndex(headers)
    },
  }

  const workDir = join(sb.base, 'work')
  const record = newRecord(sb.src, sb.targetDir, 'src-ws')
  let err = null
  try {
    await runMigration({ sp, reg, record, workDir, persist: async () => {}, liveStore: null })
  } catch (e) { err = e }

  check('注册表阶段失败被上报',
    record.status === 'failed' && /注入的注册表失败/.test(String((err && err.message) || '')), record.status)
  check('回滚后落点被清掉', !(await exists(dest)), dest)
  check('回滚后 work 目录不残留', !(await exists(workDir)), workDir)
  check('回滚后注册表路径未变',
    sb.reg.get('ws-main').path === sb.src && sb.reg.get('ws-child').path === sb.child)

  for (const s of sb.sessions.slice(0, 3)) {
    const dir = join(sb.root, projectKeyFor(s.cwd), encodeSegmentFor(s.id))
    const ok = await exists(dir)
    const { header } = ok ? await readLogHeader(join(dir, 'session.v4.jsonl.zstd')) : { header: {} }
    check(`回滚后会话 ${s.id} 回到原位且 cwd 未变`, ok && header.cwd === s.cwd, `${ok} ${header.cwd}`)
    const newCwd = s.cwd === sb.src ? dest : join(dest, 'child')
    check(`回滚后会话 ${s.id} 不在新 projectKey 下`,
      !(await exists(join(sb.root, projectKeyFor(newCwd), encodeSegmentFor(s.id)))))
  }
  const cache = JSON.parse(await readFile(join(sb.projcache, 'session-aaaa.json'), 'utf8'))
  check('回滚后投影缓存已还原',
    cache.identity.cwd === sb.src && cache.workingDirectory === sb.src, JSON.stringify(cache.identity))
  await rm(sb.base, { recursive: true, force: true })
}

/* ===== 场景 8：成功后不留残留（work 目录、被搬空的旧 projectKey 目录） ===== */
{
  const sb = await sandbox()
  const sp = await makeSp(sb.root)
  const workDir = join(sb.base, 'work')
  const record = newRecord(sb.src, sb.targetDir, 'src-ws')
  await runMigration({ sp, reg: sb.reg, record, workDir, persist: async () => {}, liveStore: null })
  check('成功后 work 目录不残留', !(await exists(workDir)), workDir)
  check('被搬空的旧 projectKey 目录已删除',
    !(await exists(join(sb.root, projectKeyFor(sb.src)))) && !(await exists(join(sb.root, projectKeyFor(sb.child)))))
  check('无关工作区的 projectKey 目录仍在', await exists(join(sb.root, projectKeyFor(sb.other))))
  await rm(sb.base, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
