/**
 * Client 半结构自测：不依赖浏览器，在 Node vm 里加载 lib/client.js 的工厂包，
 * 校验两个设置区块都注册成功，并用固定的 hook 状态渲染「会话迁移」面板的多个分支：
 * 空数据、带迁移记录、普通选中、归属缺失待修复、预检通过、修复归属预检。
 * 运行见同目录 README.md。
 */
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
  if (!ok) failures++
}

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
let loaded = null
const sandbox = {
  window: { __ModuleLoader__: { load(def) { loaded = def } } },
  console,
  document: undefined,
  fetch: async () => { throw new Error('fetch should not be called during static render') },
  setInterval, clearInterval, setTimeout, clearTimeout,
}
vm.createContext(sandbox)
vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
check('Client 包通过 __ModuleLoader__.load 注册', !!loaded && loaded.id === 'dsh-workspace-migrator')
check('factory 是函数', !!loaded && typeof loaded.factory === 'function')

// hook 状态：stateValues 非空时，按调用顺序依次返回给定状态（每个 useState 的初值被忽略）。
const hookState = { values: null, index: 0 }
const React = {
  createElement(type, props, ...children) { return { type, props: props || {}, children } },
  useState(initial) {
    let value = initial
    if (hookState.values && hookState.index < hookState.values.length) value = hookState.values[hookState.index]
    hookState.index++
    return [typeof value === 'function' ? value() : value, function () {}]
  },
  useEffect() {},
  useCallback(fn) { return fn },
  useRef(initial) { return { current: initial } },
  Component: class { constructor(props) { this.props = props; this.state = {} } setState(patch) { Object.assign(this.state, patch) } },
}
const mod = loaded.factory(function (name) {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})
check('模块注入只依赖 slots', Array.isArray(mod.inject) && mod.inject.includes('slots') && typeof mod.apply === 'function')

const registrations = []
const ctx = {
  slots: {
    inject(name, callback) {
      const reg = callback()
      registrations.push({ name, reg })
      return function () {}
    },
    register(options, Component) { return { options, Component } },
  },
}
mod.apply(ctx)
check('注册了两个 settings.section 区块', registrations.length === 2 && registrations.every((r) => r.name === 'settings.section' && r.reg && typeof r.reg.Component === 'function'),
  registrations.map((r) => r.reg && r.reg.options && r.reg.options.id).join(', '))
const workspaceReg = registrations.find((r) => r.reg.options.id === 'workspace-migrator')
const sessionReg = registrations.find((r) => r.reg.options.id === 'workspace-migrator.sessions')
check('保留原「工作区迁移」区块', !!workspaceReg && workspaceReg.reg.options.label === '工作区迁移' && workspaceReg.reg.options.order === 95)
check('新增「会话迁移」区块', !!sessionReg && sessionReg.reg.options.label === '会话迁移' && sessionReg.reg.options.order === 96)

function collectText(node, out = []) {
  if (node == null || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const item of node) collectText(item, out); return out }
  if (typeof node === 'object' && 'children' in node) {
    // 普通元素直接收集；函数组件（例如 SessionMoveCard）需要展开后收集，这样记录卡片漏定义时测试会失败。
    if (typeof node.type === 'function') {
      const expanded = node.type(node.props || {})
      collectText(expanded, out)
      return out
    }
    if (node.props && typeof node.props.placeholder === 'string') out.push('placeholder:' + node.props.placeholder)
    for (const child of node.children || []) collectText(child, out)
  }
  return out
}

function walkElements(node, visit) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) walkElements(item, visit); return }
  if (!('children' in node)) return
  if (typeof node.type === 'function') {
    walkElements(node.type(node.props || {}), visit)
    return
  }
  visit(node)
  for (const child of node.children || []) walkElements(child, visit)
}

function renderSessionWithState(stateValues) {
  const tree = sessionReg.reg.Component()
  const panel = tree && tree.children && tree.children[0]
  hookState.values = stateValues
  hookState.index = 0
  try { return { tree: panel.type(panel.props || {}) } }
  catch (error) { return { error } }
  finally { hookState.values = null }
}

// ---- 初始（尚未加载数据）渲染 ----
hookState.values = null
hookState.index = 0
let initialTree = null
let initialError = null
try {
  const sessionTree = sessionReg.reg.Component()
  const sessionPanel = sessionTree && sessionTree.children && sessionTree.children[0]
  initialTree = sessionPanel.type(sessionPanel.props || {})
} catch (error) { initialError = error }
const initialText = initialError ? '' : collectText(initialTree).join('\n')
check('SessionPanel 初始渲染不抛错', !initialError, initialError ? String(initialError.stack || initialError).slice(0, 300) : '')
for (const text of ['会话迁移', '筛选会话', '要移动的会话', '目标工作区', '预检', '开始移动', '只会移动选中的这一个会话', 'placeholder:按标题、ID 或当前工作区筛选']) {
  check('会话面板包含：' + text, initialText.includes(text))
}

// ---- 数据与状态夹具 ----
const wsSrc = { id: 'ws-src', title: 'DSH插件开发', path: 'C:/Workspace/DSH插件开发', sessionCount: 2 }
const wsTarget = { id: 'ws-target', title: 'dsh-workbench', path: 'C:/Workspace/DSH插件开发/dsh-workbench', sessionCount: 1 }
const wsOther = { id: 'ws-other', title: '其它工作区', path: 'C:/Workspace/other', sessionCount: 0 }
const workspaces = [wsSrc, wsTarget, wsOther]
const sessions = [
  { id: 'session-a', title: '开发DSH工作台插件', cwd: wsSrc.path, workspaceId: 'ws-src', workspaceTitle: 'DSH插件开发', needsRepair: false, parentSession: null, archived: false },
  { id: 'session-b', title: '另一个会话', cwd: wsTarget.path, workspaceId: 'ws-target', workspaceTitle: 'dsh-workbench', needsRepair: false, parentSession: null, archived: false },
  { id: 'session-c', title: '需修复的会话', cwd: wsTarget.path, workspaceId: 'ws-target', workspaceTitle: 'dsh-workbench', needsRepair: true, parentSession: null, archived: false },
]
const doneRecord = {
  id: 'move-1', kind: 'session', status: 'done', sessionId: 'session-a', sessionTitle: '开发DSH工作台插件',
  oldWorkspaceTitle: 'DSH插件开发', targetWorkspaceTitle: 'dsh-workbench', oldWorkspaceId: 'ws-src', targetWorkspaceId: 'ws-target',
  oldCwd: wsSrc.path, newCwd: wsTarget.path, needsRepair: false, notes: ['已同步会话投影缓存的 3 处路径字段。'],
}
const dataWithRecords = { ok: true, running: null, capabilities: {}, workspaces, sessions, migrations: [], sessionMoves: [doneRecord], sessionsError: null }
function sessionState({ data = dataWithRecords, error = '', loading = false, filter = '', selectedId = '', targetId = '', plan = null, busy = false, planStatus = 'idle', planError = '' } = {}) {
  // 顺序与 SessionPanel 的 useState 调用顺序一致：data,error,loading,filter,selectedId,targetId,plan,busy,planStatus,planError
  return [data, error, loading, filter, selectedId, targetId, plan, busy, planStatus, planError]
}

// A. 带迁移记录的数据加载后渲染（曾因 SessionMoveCard 不可见而报错）
{
  const r = renderSessionWithState(sessionState())
  check('数据加载 + 有会话迁移记录时渲染不抛错', !r.error, r.error ? String(r.error.stack || r.error).slice(0, 300) : '')
  const text = r.error ? '' : collectText(r.tree).join('\n')
  check('渲染出迁移记录卡片', text.includes('会话迁移记录') && text.includes('从：DSH插件开发 → 到：dsh-workbench') && text.includes('移除记录') && text.includes('已同步会话投影缓存的 3 处路径字段。'))
  const optgroups = []
  if (!r.error) walkElements(r.tree, (node) => { if (node.type === 'optgroup') optgroups.push(node.props.label) })
  check('会话下拉按工作区分组并显示标题', text.includes('开发DSH工作台插件') && text.includes('需修复的会话') && optgroups.includes('DSH插件开发（1）') && optgroups.includes('dsh-workbench（2）'), JSON.stringify(optgroups))
}

// B. 选中普通会话：目标下拉排除它当前所在的工作区
{
  const r = renderSessionWithState(sessionState({ selectedId: 'session-a', targetId: 'ws-target' }))
  check('普通选中渲染不抛错', !r.error, r.error ? String(r.error.stack || r.error).slice(0, 300) : '')
  const text = r.error ? '' : collectText(r.tree).join('\n')
  check('显示选中会话的当前工作区', text.includes('当前工作区：DSH插件开发'))
  const selects = []
  if (!r.error) walkElements(r.tree, (node) => { if (node.type === 'select') selects.push(node) })
  const targetSelect = selects[1]
  const targetValues = []
  if (targetSelect) walkElements(targetSelect.children, (node) => { if (node.type === 'option') targetValues.push(node.props.value) })
  check('普通会话的目标下拉排除当前工作区', targetValues.includes('ws-target') && targetValues.includes('ws-other') && !targetValues.includes('ws-src'), JSON.stringify(targetValues))
}

// C. 归属缺失的会话：提示修复，并且允许把当前所在工作区选作修复目标
{
  const r = renderSessionWithState(sessionState({ selectedId: 'session-c', targetId: 'ws-target' }))
  check('归属缺失选中渲染不抛错', !r.error, r.error ? String(r.error.stack || r.error).slice(0, 300) : '')
  const text = r.error ? '' : collectText(r.tree).join('\n')
  check('归属缺失时显示修复提示', text.includes('检测到该会话的注册表归属缺失'))
  const selects = []
  if (!r.error) walkElements(r.tree, (node) => { if (node.type === 'select') selects.push(node) })
  const targetSelect = selects[1]
  const targetValues = []
  if (targetSelect) walkElements(targetSelect.children, (node) => { if (node.type === 'option') targetValues.push(node.props.value) })
  check('归属缺失时目标下拉允许选当前工作区用于修复', targetValues.includes('ws-target') && targetValues.includes('ws-src') && targetValues.includes('ws-other'), JSON.stringify(targetValues))
}

// D. 预检通过的计划视图
{
  const plan = {
    sessionId: 'session-a', title: '开发DSH工作台插件', oldCwd: wsSrc.path, newCwd: wsTarget.path,
    oldWorkspace: wsSrc, targetWorkspace: wsTarget, alreadyAtTarget: false, needsRepair: false,
    locatable: true, sessionDir: 'C:/sessions/old/session-a', targetDir: 'C:/sessions/new/session-a',
    targetDirExists: false, generations: 1, bytes: 3286197, childSessionCount: 3, archived: false,
    warnings: ['该会话有 3 个直接子会话；本次只移动它本身，子会话保持原位。'],
  }
  const r = renderSessionWithState(sessionState({ selectedId: 'session-a', targetId: 'ws-target', plan, planStatus: 'ok' }))
  check('预检通过视图渲染不抛错', !r.error, r.error ? String(r.error.stack || r.error).slice(0, 300) : '')
  const text = r.error ? '' : collectText(r.tree).join('\n')
  check('预检通过视图显示计划字段与警告', text.includes('预检通过') && text.includes('现在可以开始移动') && text.includes('C:/sessions/new/session-a') && text.includes('该会话有 3 个直接子会话'))
  check('普通预检通过时按钮为「开始移动」', text.includes('开始移动'))
}

// E. 修复归属的预检通过视图
{
  const repairPlan = {
    sessionId: 'session-c', title: '需修复的会话', oldCwd: wsTarget.path, newCwd: wsTarget.path,
    oldWorkspace: wsTarget, targetWorkspace: wsTarget, alreadyAtTarget: true, needsRepair: true,
    locatable: true, sessionDir: 'C:/sessions/new/session-c', targetDir: 'C:/sessions/new/session-c',
    targetDirExists: false, generations: 1, bytes: 100, childSessionCount: 0, archived: false,
    warnings: ['会话已指向目标工作区路径，但注册表归属缺失（可能是上次迁移中断）；继续执行只修复归属关系。'],
  }
  const r = renderSessionWithState(sessionState({ selectedId: 'session-c', targetId: 'ws-target', plan: repairPlan, planStatus: 'ok' }))
  check('修复归属预检视图渲染不抛错', !r.error, r.error ? String(r.error.stack || r.error).slice(0, 300) : '')
  const text = r.error ? '' : collectText(r.tree).join('\n')
  check('修复归属视图显示「预检通过（修复归属）」与「修复归属」按钮', text.includes('预检通过（修复归属）') && text.includes('修复归属') && text.includes('cwd（已就位）'))
}

const wsTree = workspaceReg.reg.Component()
const wsPanel = wsTree && wsTree.children && wsTree.children[0]
hookState.values = null
hookState.index = 0
let wsText = ''
try { wsText = collectText(wsPanel.type(wsPanel.props || {})).join('\n') } catch (e) { wsText = 'ERR ' + (e && e.stack || e) }
check('原工作区迁移面板静态渲染不抛错', !wsText.startsWith('ERR '), wsText.startsWith('ERR ') ? wsText.slice(0, 300) : '')
check('原工作区迁移面板仍包含核心文案', ['工作区迁移', '要迁移的工作区', '开始迁移', '预检'].every((t) => wsText.includes(t)))

console.log(`\n${failures === 0 ? '全部通过' : failures + ' 项失败'}`)
process.exit(failures === 0 ? 0 : 1)
