/**
 * dsh-workspace-migrator — 浏览器端 Client 半（单文件、零构建、手写闭包工厂包）。
 *
 * 只做三件事：选工作区 + 填目标路径、触发迁移、轮询展示状态。
 * 全部数据走 Host 同源接口 `/workspace-migrator/*`；任何异常都只显示在面板里，
 * 绝不向外抛（抛错会拖垮整个 web-shell 启动）。
 *
 * 交互约定（严格分离「检查」与「迁移」）：
 *   - 「预检」只调用只读的 `/plan`，绝不触发任何复制/搬运/改写；
 *   - 预检完成后明确显示「预检通过 / 预检失败」；
 *   - 只有预检通过时「开始迁移」才高亮可点，默认与失败时一律置灰不可交互；
 *   - 改动工作区或目标路径后，预检结果立即作废，必须重新预检。
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-migrator',
  factory: function (require) {
    'use strict'

    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useCallback = React.useCallback
    var useRef = React.useRef

    var API = '/workspace-migrator'
    var POLL_MS = 1500

    var CSS = [
      '.wm-root{display:flex;flex-direction:column;gap:12px;max-width:820px;padding:8px 2px 28px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-primary,inherit)}',
      '.wm-title{font-size:16px;font-weight:650;margin:0}',
      '.wm-sub{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a);margin:0}',
      '.wm-card{border:1px solid var(--dsw-alias-border-l2,#3a3a3a);border-radius:12px;padding:12px 14px;background:var(--dsw-alias-fill-elevated,transparent);display:flex;flex-direction:column;gap:8px}',
      '.wm-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.wm-field{display:flex;flex-direction:column;gap:4px;flex:1 1 260px;min-width:0}',
      '.wm-field label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#9a9a9a)}',
      '.wm-field input,.wm-field select{box-sizing:border-box;width:100%;min-height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,#3a3a3a);border-radius:9px;background:var(--dsw-alias-fill-subtle,transparent);color:inherit;font:inherit;font-size:12px}',
      '.wm-btn{appearance:none;min-height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2,#3a3a3a);border-radius:9px;background:var(--dsw-alias-fill-subtle,transparent);color:inherit;font:inherit;font-size:12px;cursor:pointer}',
      '.wm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.wm-btn:disabled{opacity:.42;cursor:not-allowed;filter:grayscale(1)}',
      '.wm-btn-primary{border-color:var(--dsw-alias-state-business-primary,#4c8dff);color:var(--dsw-alias-state-business-primary,#4c8dff)}',
      '.wm-btn-ready{border-color:var(--dsw-alias-state-business-primary,#4c8dff);background:var(--dsw-alias-state-business-primary,#4c8dff);color:#fff;font-weight:600}',
      '.wm-btn-ready:hover:not(:disabled){background:var(--dsw-alias-state-business-primary,#4c8dff);filter:brightness(1.1)}',
      '.wm-btn-danger{border-color:var(--dsw-alias-state-error-primary,#e5484d);color:var(--dsw-alias-state-error-primary,#e5484d)}',
      '.wm-err{border:1px solid var(--dsw-alias-state-error-primary,#e5484d);border-radius:10px;padding:8px 10px;color:var(--dsw-alias-state-error-primary,#e5484d);white-space:pre-wrap}',
      '.wm-note{color:var(--dsw-alias-label-tertiary,#8a8a8a);font-size:11px;white-space:pre-wrap}',
      '.wm-tag{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l2,#3a3a3a);border-radius:999px;padding:1px 8px;font-size:11px}',
      '.wm-tag-done{border-color:var(--dsw-alias-state-success-primary,#3fb950);color:var(--dsw-alias-state-success-primary,#3fb950)}',
      '.wm-tag-run{border-color:var(--dsw-alias-state-business-primary,#4c8dff);color:var(--dsw-alias-state-business-primary,#4c8dff)}',
      '.wm-tag-wait{border-color:var(--dsw-alias-state-warn-primary,#eab308);color:var(--dsw-alias-state-warn-primary,#eab308)}',
      '.wm-tag-fail{border-color:var(--dsw-alias-state-error-primary,#e5484d);color:var(--dsw-alias-state-error-primary,#e5484d)}',
      '.wm-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;word-break:break-all}',
      '.wm-bar{height:6px;border-radius:999px;background:var(--dsw-alias-fill-subtle,rgba(127,127,127,.2));overflow:hidden}',
      '.wm-bar > i{display:block;height:100%;background:var(--dsw-alias-state-business-primary,#4c8dff)}',
    ].join('\n')

    function useStyle() {
      useEffect(function () {
        if (document.getElementById('wm-style')) return
        var el = document.createElement('style')
        el.id = 'wm-style'
        el.textContent = CSS
        document.head.appendChild(el)
        return function () { var node = document.getElementById('wm-style'); if (node) node.remove() }
      }, [])
    }

    function api(path, body) {
      var init = body === undefined
        ? { method: 'GET', headers: { accept: 'application/json' } }
        : { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }
      return fetch(API + path, init).then(function (res) {
        return res.json().catch(function () { return null }).then(function (data) {
          if (!res.ok || !data || data.ok === false) {
            var error = new Error((data && data.error) || ('请求失败（' + res.status + '）'))
            error.code = data && data.code
            throw error
          }
          return data
        })
      })
    }

    function statusTag(status) {
      var map = {
        running: ['wm-tag wm-tag-run', '迁移中'],
        'pending-restart': ['wm-tag wm-tag-wait', '等待 DSH 重启'],
        done: ['wm-tag wm-tag-done', '迁移完成'],
        'source-deleted': ['wm-tag wm-tag-done', '已删除原工作区'],
        failed: ['wm-tag wm-tag-fail', '失败'],
      }
      var item = map[status] || ['wm-tag', String(status || '未知')]
      return h('span', { className: item[0] }, item[1])
    }

    function phaseText(progress) {
      if (!progress) return ''
      var phase = progress.phase
      if (phase === 'probe') return '正在确认会话写状态…'
      if (phase === 'copy') return '正在复制工作区文件：' + (progress.filesCopied || 0) + ' 个文件'
      if (phase === 'copy-done') return '文件复制完成：' + (progress.filesCopied || 0) + ' 个文件'
      if (phase === 'sessions') return '正在搬运会话：' + (progress.sessionsDone || 0) + ' / ' + (progress.sessionsTotal || 0)
      if (phase === 'registry') return '正在更新工作区注册表…'
      return ''
    }

    function formatSize(bytes) {
      var n = Number(bytes) || 0
      if (n < 1024) return n + ' B'
      if (n < 1048576) return Math.round(n / 102.4) / 10 + ' KB'
      return Math.round((n / 1048576) * 10) / 10 + ' MB'
    }

    function trimSep(p) {
      return String(p || '').replace(/[\\/]+$/, '')
    }

    function basenameOf(p) {
      var parts = trimSep(p).split(/[\\/]+/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : ''
    }

    function isValidFolderName(name) {
      var n = String(name || '').trim()
      if (!n || n === '.' || n === '..') return false
      if (/[<>:"/\\|?*]/.test(n)) return false
      if (/[. ]$/.test(n)) return false
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(n)) return false
      return true
    }

    /** 落地文件夹名默认值：源路径本身是已注册工作区时取工作区标题，否则取源目录名。 */
    function defaultFolderName(sourcePath, workspaces) {
      var base = basenameOf(sourcePath)
      var src = trimSep(sourcePath).toLowerCase()
      for (var i = 0; i < (workspaces || []).length; i++) {
        var w = workspaces[i]
        if (trimSep(w.path).toLowerCase() !== src) continue
        var title = String(w.title || '').trim()
        if (isValidFolderName(title)) return title
      }
      return base
    }

    function joinPath(dir, name) {
      var d = trimSep(dir)
      var n = String(name || '').trim()
      if (!d) return n
      if (!n) return d
      return d + '\\' + n
    }

    // 类组件实现的错误边界：面板内部异常只降级成一行提示，不冒泡到 web-shell
    var ErrorBoundary = (function () {
      function Boundary(props) {
        React.Component.call(this, props)
        this.state = { error: null }
      }
      Boundary.prototype = Object.create(React.Component.prototype)
      Boundary.prototype.constructor = Boundary
      Boundary.prototype.componentDidCatch = function (error) { this.setState({ error: error }) }
      Boundary.prototype.render = function () {
        if (this.state.error) {
          return h('div', { className: 'wm-err' }, '面板渲染出错：' + String((this.state.error && this.state.error.message) || this.state.error))
        }
        return this.props.children
      }
      return Boundary
    })()

    function MigrationCard(props) {
      var record = props.record
      var onDelete = props.onDelete
      var onDismiss = props.onDismiss
      var busy = props.busy
      var progress = record.progress || {}
      var total = progress.sessionsTotal || 0
      var done = progress.sessionsDone || 0
      var ratio = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0

      return h('div', { className: 'wm-card' },
        h('div', { className: 'wm-row' },
          statusTag(record.status),
          h('span', { className: 'wm-mono' }, record.sourcePath || ''),
        ),
        record.destPath
          ? h('div', { className: 'wm-row' },
            h('span', { className: 'wm-mono' }, '目标目录：' + (record.targetPath || '')),
          )
          : h('div', { className: 'wm-row' },
            h('span', { className: 'wm-mono' }, '→ ' + (record.targetPath || '')),
          ),
        record.destPath && h('div', { className: 'wm-row' },
          h('span', { className: 'wm-mono' }, '落点：' + record.destPath),
        ),
        record.status === 'running' && h('div', { className: 'wm-note' }, phaseText(progress)),
        record.status === 'running' && total > 0 && h('div', { className: 'wm-bar' }, h('i', { style: { width: ratio + '%' } })),
        record.status === 'pending-restart' && h('div', { className: 'wm-note' },
          '已排队：请重启 DSH，并在自动完成前不要打开该工作区的会话。'),
        record.error && h('div', { className: 'wm-err' }, record.error),
        (record.notes || []).length > 0 && h('div', { className: 'wm-note' }, (record.notes || []).join('\n')),
        h('div', { className: 'wm-row' },
          record.status === 'done' && h('button', {
            className: 'wm-btn wm-btn-danger',
            disabled: busy,
            onClick: function () { onDelete(record) },
          }, '删除原工作区文件'),
          h('button', {
            className: 'wm-btn',
            disabled: busy || record.status === 'running',
            onClick: function () { onDismiss(record) },
          }, '移除记录'),
        ),
      )
    }

    function Panel() {
      useStyle()
      var s1 = useState(null); var data = s1[0]; var setData = s1[1]
      var s2 = useState(''); var error = s2[0]; var setError = s2[1]
      var s3 = useState(true); var loading = s3[0]; var setLoading = s3[1]
      var s4 = useState(''); var source = s4[0]; var setSource = s4[1]
      var s5 = useState(''); var target = s5[0]; var setTarget = s5[1]
      var s6 = useState(null); var plan = s6[0]; var setPlan = s6[1]
      var s7 = useState(false); var busy = s7[0]; var setBusy = s7[1]
      // 预检状态机：idle（未预检）| checking（预检中）| ok（通过）| failed（失败）
      var s8 = useState('idle'); var planStatus = s8[0]; var setPlanStatus = s8[1]
      var s9 = useState(''); var planError = s9[0]; var setPlanError = s9[1]
      var s10 = useState(''); var folderName = s10[0]; var setFolderName = s10[1]
      var timerRef = useRef(null)

      var refresh = useCallback(function () {
        return api('/state').then(function (res) {
          setData(res)
          setError('')
          setLoading(false)
          return res
        }).catch(function (e) {
          setError(String((e && e.message) || e))
          setLoading(false)
        })
      }, [])

      useEffect(function () {
        refresh()
        return function () { if (timerRef.current) clearInterval(timerRef.current) }
      }, [refresh])

      // 有迁移在跑或排队时轮询
      useEffect(function () {
        var migrations = (data && data.migrations) || []
        var active = migrations.some(function (m) { return m.status === 'running' })
        if (active && !timerRef.current) {
          timerRef.current = setInterval(function () { refresh() }, POLL_MS)
        } else if (!active && timerRef.current) {
          clearInterval(timerRef.current)
          timerRef.current = null
        }
      }, [data, refresh])

      var workspaces = (data && data.workspaces) || []
      var migrations = (data && data.migrations) || []
      var running = Boolean(data && data.running)

      // 任何输入变化都会作废上一次预检结果，「开始迁移」重新置灰
      var resetPlan = useCallback(function () {
        setPlan(null)
        setPlanStatus('idle')
        setPlanError('')
      }, [])

      var onPlan = useCallback(function () {
        setBusy(true); setError(''); setPlan(null); setPlanError(''); setPlanStatus('checking')
        return api('/plan', { sourcePath: source, targetPath: target, folderName: folderName })
          .then(function (res) {
            var p = res.plan
            setPlan(p)
            var broken = (p.sessions || []).filter(function (s) { return s.locatable === false })
            if (broken.length > 0) {
              setPlanStatus('failed')
              setPlanError('有 ' + broken.length + ' 个会话无法在磁盘上定位，迁移会被拒绝：' +
                broken.slice(0, 5).map(function (s) { return s.id }).join('、'))
              return
            }
            setPlanStatus('ok')
          })
          .catch(function (e) {
            setPlanStatus('failed')
            setPlanError(String((e && e.message) || e))
          })
          .then(function () { setBusy(false) })
      }, [source, target, folderName])

      var onMigrate = useCallback(function () {
        if (planStatus !== 'ok') return
        setBusy(true); setError('')
        var payload = {
          sourcePath: (plan && plan.sourcePath) || source,
          targetPath: (plan && plan.targetPath) || target,
          folderName: (plan && plan.folderName) || folderName,
          queueIfBusy: true,
        }
        return api('/migrate', payload)
          .then(function () { resetPlan(); return refresh() })
          .catch(function (e) { setError(String((e && e.message) || e)) })
          .then(function () { setBusy(false) })
      }, [planStatus, plan, source, target, folderName, refresh, resetPlan])

      var onDelete = useCallback(function (record) {
        if (!window.confirm('确认删除原工作区目录？\n' + record.sourcePath + '\n\n该操作不可撤销（会话数据已迁移到新路径）。')) return
        setBusy(true); setError('')
        api('/delete-source', { migrationId: record.id })
          .then(function () { return refresh() })
          .catch(function (e) { setError(String((e && e.message) || e)) })
          .then(function () { setBusy(false) })
      }, [refresh])

      var onDismiss = useCallback(function (record) {
        setBusy(true); setError('')
        api('/dismiss', { migrationId: record.id })
          .then(function () { return refresh() })
          .catch(function (e) { setError(String((e && e.message) || e)) })
          .then(function () { setBusy(false) })
      }, [refresh])

      var planOk = planStatus === 'ok'
      var nameOk = isValidFolderName(folderName)
      var canPlan = !busy && !running && Boolean(source) && Boolean(target) && nameOk && planStatus !== 'checking'
      var canMigrate = planOk && !busy && !running

      var planView = null
      if (planStatus === 'checking') {
        planView = h('div', { className: 'wm-card' },
          h('div', { className: 'wm-row' }, h('span', { className: 'wm-tag wm-tag-run' }, '预检中')),
          h('div', { className: 'wm-note' }, '正在做只读检查（统计文件、定位会话），不会复制或搬动任何数据…'),
        )
      } else if (planOk && plan) {
        var wsTitles = (plan.workspaces || []).map(function (w) { return w.title })
        planView = h('div', { className: 'wm-card' },
          h('div', { className: 'wm-row' },
            h('span', { className: 'wm-tag wm-tag-done' }, '预检通过'),
            h('span', { className: 'wm-note' }, '现在可以开始迁移'),
          ),
          h('div', { className: 'wm-note' },
            '实际落点：' + (plan.destPath || '') + '\n' +
            '目标目录：' + (plan.targetPath || '') + (plan.targetExists ? '（已存在，只当父目录）' : '（不存在，将新建）') + '\n' +
            '落点状态：' + (plan.destExists ? (plan.destEmpty ? '已存在且为空，将直接写入' : '已存在') : '不存在，将新建') + '\n' +
            '工作区：' + (wsTitles.length > 0 ? wsTitles.join('、') : '无（源路径下没有已注册工作区，只搬会话与文件）') + '\n' +
            '会话：' + (plan.sessions || []).length + ' 个\n' +
            '文件：' + ((plan.estimate && plan.estimate.files) || 0) + ' 个，约 ' + formatSize(plan.estimate && plan.estimate.bytes)),
          (plan.warnings || []).length > 0 && h('div', { className: 'wm-note' }, (plan.warnings || []).join('\n')),
          h('div', { className: 'wm-note' },
            '预检不检查会话是否正被 DSH 打开；正式开始时若会话被占用，会自动排队到重启后完成。'),
        )
      } else if (planStatus === 'failed') {
        planView = h('div', { className: 'wm-card' },
          h('div', { className: 'wm-row' }, h('span', { className: 'wm-tag wm-tag-fail' }, '预检失败')),
          h('div', { className: 'wm-err' }, planError || '预检未通过'),
          h('div', { className: 'wm-note' }, '预检未通过时不会执行任何迁移；修正后请重新预检。'),
        )
      }

      return h('div', { className: 'wm-root' },
        h('h3', { className: 'wm-title' }, '工作区迁移'),
        h('p', { className: 'wm-sub' },
          '把一个工作区文件夹（连同其子工作区与会话）整体复制到「目标目录\\落地文件夹名」：会话头 cwd 与注册表路径会自动改写，侧边栏无需重启即可生效。迁移成功后才会出现「删除原工作区文件」。'),
        loading && !data && h('div', { className: 'wm-note' }, '加载中…'),
        error && h('div', { className: 'wm-err' }, error),
        h('div', { className: 'wm-card' },
          h('div', { className: 'wm-row' },
            h('div', { className: 'wm-field' },
              h('label', null, '要迁移的工作区'),
              h('select', {
                value: source,
                onChange: function (e) {
                  var v = e.target.value
                  setSource(v)
                  setFolderName(v ? defaultFolderName(v, workspaces) : '')
                  resetPlan()
                },
              },
                h('option', { value: '' }, '请选择…'),
                workspaces.map(function (w) {
                  return h('option', { key: w.id, value: w.path }, w.title + '（' + w.sessionCount + ' 会话）')
                }),
              ),
            ),
            h('div', { className: 'wm-field' },
              h('label', null, '目标目录（工作区文件夹会整体放进去）'),
              h('input', {
                type: 'text',
                value: target,
                placeholder: '例如 D:\\Work',
                onChange: function (e) { setTarget(e.target.value); resetPlan() },
              }),
            ),
            h('div', { className: 'wm-field' },
              h('label', null, '落地文件夹名'),
              h('input', {
                type: 'text',
                value: folderName,
                placeholder: '默认取源目录名',
                onChange: function (e) { setFolderName(e.target.value); resetPlan() },
              }),
            ),
          ),
          h('div', { className: 'wm-note' },
            (source && target && folderName)
              ? '实际落点：' + joinPath(target, folderName)
              : '工作区文件夹会被整体放进「目标目录\\落地文件夹名」；落点必须不存在或为空目录。'),
          Boolean(folderName) && !nameOk && h('div', { className: 'wm-err' },
            '落地文件夹名不合法：不能包含 \\ / : * ? " < > | ，不能以空格或点结尾，也不能用系统保留名。'),
          h('div', { className: 'wm-row' },
            h('button', {
              className: 'wm-btn',
              disabled: !canPlan,
              onClick: onPlan,
            }, planStatus === 'checking' ? '预检中…' : '预检'),
            h('button', {
              className: 'wm-btn' + (planOk ? ' wm-btn-ready' : ''),
              disabled: !canMigrate,
              onClick: onMigrate,
            }, '开始迁移'),
            running && h('span', { className: 'wm-note' }, '已有迁移在执行…'),
          ),
          h('div', { className: 'wm-note' }, planOk
            ? '预检通过：点击「开始迁移」才会真正复制文件、搬运会话并改写注册表。'
            : '「预检」只做检查，不会迁移任何数据；预检通过后「开始迁移」才会高亮可用。'),
          planView,
        ),
        migrations.length > 0 && h('div', { className: 'wm-note' }, '迁移记录'),
        migrations.map(function (record) {
          return h(MigrationCard, {
            key: record.id,
            record: record,
            busy: busy,
            onDelete: onDelete,
            onDismiss: onDismiss,
          })
        }),
      )
    }

    function apply(ctx) {
      try {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            { name: 'settings.section', id: 'workspace-migrator', order: 95, label: '工作区迁移' },
            function WorkspaceMigratorEntry() {
              return h(ErrorBoundary, null, h(Panel, null))
            },
          )
        })
      } catch (error) {
        try { console.warn('[dsh-workspace-migrator] client apply 失败：' + String((error && error.message) || error)) } catch (e) { /* ignore */ }
      }
    }

    return { inject: ['slots'], apply: apply }
  },
})
