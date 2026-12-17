/**
 * 真实数据只读回归 —— 只读，不改任何 DSH 数据。
 *
 * 校验四件事：
 *   1. projectKey / 会话目录推导与真实 sessions 目录完全一致
 *   2. frame0 改写只动第 1 帧、其余字节逐位不变、整本仍可解码
 *   3. planMigration 在真实注册表 + 真实会话上能正确列出落点、受影响会话与子工作区
 *   4. planSessionMove / listSessionSummaries 在真实数据上只读可用
 *
 * 数据根默认 ~/.dsh，可用环境变量 DSH_HOME 覆盖；找不到数据就跳过（退出码 0）。
 * 运行见同目录 README.md。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import zlib from 'node:zlib'

const LIB = new URL('../lib/', import.meta.url)
const { projectKeyFor, encodeSegmentFor } = await import(new URL('session-paths.js', LIB).href)
const { isUnder, planMigration } = await import(new URL('migrate.js', LIB).href)
const { planSessionMove, listSessionSummaries } = await import(new URL('session-migrate.js', LIB).href)
const { readHeaderFrame, rewriteFrame0CwdInMemory, scanZstdFrames } = await import(new URL('zstd-frame.js', LIB).href)

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const SESSIONS = join(DSH_HOME, 'sessions')
const WS_JSON = join(DSH_HOME, 'storages', 'workspace.json')

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
  if (!ok) failures++
}

const exists = (p) => stat(p).then(() => true, () => false)
if (!(await exists(SESSIONS)) || !(await exists(WS_JSON))) {
  console.log(`跳过：没有找到 DSH 数据（${SESSIONS} / ${WS_JSON}）`)
  process.exit(0)
}

/* ---------- 1. 推导校验 ---------- */
const logs = []
async function walk(dir) {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) await walk(p)
    else if (/^session\.v\d+\.jsonl\.zstd$/.test(ent.name)) logs.push(p)
  }
}
await walk(SESSIONS)

if (logs.length === 0) {
  console.log('跳过：sessions 根下没有任何会话日志')
  process.exit(0)
}

let deriveOk = 0
let deriveBad = 0
const entries = []
for (const file of logs) {
  const buf = await readFile(file)
  const { header } = readHeaderFrame(buf)
  entries.push({ header })
  const projectDir = file.slice(0, file.lastIndexOf('\\', file.lastIndexOf('\\') - 1))
  const expectedKey = projectDir.slice(projectDir.lastIndexOf('\\') + 1)
  let derived
  try { derived = projectKeyFor(header.cwd) } catch { derived = null }
  if (derived === expectedKey) deriveOk++
  else {
    deriveBad++
    console.log('   推导不一致:', header.id, 'cwd=' + header.cwd, 'expected=' + expectedKey, 'derived=' + derived)
  }
}
check('projectKey 推导与真实目录一致', deriveBad === 0, `${deriveOk}/${logs.length} 一致`)

/* ---------- 2. frame0 改写（内存版，不落盘） ---------- */
const sample = logs[0]
const original = await readFile(sample)
const beforeFrames = scanZstdFrames(original).frames.length
const beforeText = zlib.zstdDecompressSync(original).toString('utf8')
const NEW_CWD = join(tmpdir(), 'wm-rewrite-check')
const rewritten = rewriteFrame0CwdInMemory(original, NEW_CWD)
const afterScan = scanZstdFrames(rewritten)
const afterHeader = readHeaderFrame(rewritten).header
const afterText = zlib.zstdDecompressSync(rewritten).toString('utf8')

check('改写后帧数不变', afterScan.frames.length === beforeFrames, `${beforeFrames} -> ${afterScan.frames.length}`)
check('改写后 header.cwd 生效', afterHeader.cwd === NEW_CWD, afterHeader.cwd)
check('frame0 之外字节逐位不变',
  original.subarray(scanZstdFrames(original).frames[0].end).equals(rewritten.subarray(afterScan.frames[0].end)))
check('整本仍可解码且行数不变',
  afterText.split('\n').filter(Boolean).length === beforeText.split('\n').filter(Boolean).length,
  `${beforeText.split('\n').filter(Boolean).length} 行`)
check('除 header 外内容一致',
  beforeText.split('\n').slice(1).join('\n') === afterText.split('\n').slice(1).join('\n'))

/* ---------- 3. planMigration（真实数据，只读） ---------- */
const wsDoc = JSON.parse(await readFile(WS_JSON, 'utf8'))
const fakeReg = {
  list: () => Object.entries(wsDoc.tables.workspaces).map(([id, r]) => ({
    id, title: r.title, path: r.path, sessionIds: r.sessionIds,
  })),
  archivedSessionIds: wsDoc.global.archivedSessionIds || [],
  get: (id) => {
    const r = wsDoc.tables.workspaces[id]
    return r ? { id, title: r.title, path: r.path, sessionIds: r.sessionIds } : undefined
  },
}
const fakeSp = { root: SESSIONS, list: async () => entries }

let index = 0
for (const ws of fakeReg.list()) {
  index++
  const source = ws.path
  const target = join(tmpdir(), `wm-plan-check-${index}`)
  let plan
  try {
    plan = await planMigration({ sp: fakeSp, reg: fakeReg, sourcePath: source, targetPath: target })
  } catch (e) {
    check(`[${ws.title}] 预检可用`, false, `${e.code || ''} ${e.message || e}`)
    continue
  }
  const expectedDest = join(target, basename(source))
  check(`[${ws.title}] 落点 = 目标目录\\源目录名`, plan.destPath === expectedDest, plan.destPath)
  check(`[${ws.title}] 会话全部可定位`, plan.sessions.every((s) => s.locatable), `${plan.sessions.length} 个会话`)
  check(`[${ws.title}] 会话 cwd 映射到落点`,
    plan.sessions.every((s) => s.newCwd === plan.destPath + s.oldCwd.slice(source.length)))
  check(`[${ws.title}] 工作区新路径映射到落点`,
    plan.workspaces.every((w) => w.newPath === plan.destPath + w.oldPath.slice(source.length)),
    JSON.stringify(plan.workspaces.map((w) => w.title)))
}

/* ---------- 4. 边界 ---------- */
check('isUnder 大小写不敏感', isUnder('C:\\A\\B', 'c:\\a'))

/* ---------- 3b. 会话级预检 / 列表（真实数据，只读） ---------- */
{
  const wss = fakeReg.list()
  const summaries = await listSessionSummaries({ sp: fakeSp, reg: fakeReg })
  check('会话摘要：数量与真实日志一致', summaries.length === entries.length, `${summaries.length}/${entries.length}`)
  check('会话摘要：有标题的会话来自投影缓存',
    summaries.filter((s) => typeof s.title === 'string' && s.title.length > 0).length > 0)
  check('会话摘要：归档标记来自注册表', summaries.some((s) => s.archived === true))

  const sourceWs = wss.find((w) => w.sessionIds.length > 0)
  const targetWs = wss.find((w) => w.id !== (sourceWs && sourceWs.id))
  if (sourceWs && targetWs) {
    let picked = null
    for (const sid of sourceWs.sessionIds) {
      let plan
      try { plan = await planSessionMove({ sp: fakeSp, reg: fakeReg, sessionId: sid, targetWorkspaceId: targetWs.id }) } catch { continue }
      if (plan.locatable) { picked = plan; break }
    }
    if (picked) {
      check('[会话预检] 新 cwd = 目标工作区 path', picked.newCwd === targetWs.path, `${picked.newCwd} <- ${picked.sessionId}`)
      check('[会话预检] 旧工作区 = 现工作区', picked.oldWorkspace && picked.oldWorkspace.id === sourceWs.id)
      check('[会话预检] 目标目录推导一致',
        picked.targetDir === join(SESSIONS, projectKeyFor(targetWs.path), encodeSegmentFor(picked.sessionId)), String(picked.targetDir))
      check('[会话预检] 预检明确标记 alreadyAtTarget / needsRepair 布尔值',
        typeof picked.alreadyAtTarget === 'boolean' && typeof picked.needsRepair === 'boolean')
      // 只读校验：预检后重新从磁盘读取该会话 header，cwd 必须仍是原值
      const logFile = logs.find((file) => file.endsWith('session-' + picked.sessionId.replace(/^session-/, '') + '\\session.v4.jsonl.zstd'))
        || logs.find((file) => file.includes(picked.sessionId))
      if (logFile) {
        const headerNow = readHeaderFrame(await readFile(logFile)).header
        check('[会话预检] 不修改磁盘 header', headerNow.cwd === picked.oldCwd, headerNow.cwd)
      }
    } else {
      console.log('跳过：真实注册表里没有可定位的会话样本')
    }
  }
}

const firstWs = fakeReg.list()[0]
if (firstWs) {
  let code = null
  try {
    await planMigration({ sp: fakeSp, reg: fakeReg, sourcePath: firstWs.path, targetPath: join(firstWs.path, 'inner') })
  } catch (e) { code = e.code }
  check('目标位于源内部被拒绝', code === 'WM_TARGET_INSIDE', String(code))

  code = null
  try {
    await planMigration({
      sp: fakeSp, reg: fakeReg, sourcePath: firstWs.path,
      targetPath: join(tmpdir(), 'wm-plan-check-bad'), folderName: 'a/b',
    })
  } catch (e) { code = e.code }
  check('非法落地名被拒绝', code === 'WM_BAD_FOLDER_NAME', String(code))
}

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
