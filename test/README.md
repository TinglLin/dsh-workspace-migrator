# 自测

三个脚本只依赖 Node 内置模块，需要 Node 22.15+（用到 `zlib` 的 zstd 支持）。在项目根目录执行：

```powershell
node test/e2e.mjs        # 沙箱端到端，不碰真实数据
node test/host.mjs       # Host 接口：同源校验 + 崩溃遗留状态收敛
node test/real-data.mjs  # 真实数据只读回归
```

如果系统 Node 太旧，也可以把 DSH Desktop 自带的 Electron 当作 Node 运行（把下面的路径换成你的 DSH 安装位置）：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& "<DSH 安装目录>\DeepSeek Harness.exe" "test\e2e.mjs"
Remove-Item Env:ELECTRON_RUN_AS_NODE
```

| 脚本 | 作用 | 副作用 |
| --- | --- | --- |
| `e2e.mjs` | 用假的 `sessionPersistence` / `workspaceRegistry` 复刻官方行为（`list()` 真读磁盘、`open(id,'write')` 抛 `already owned` 模拟占用、`mutate()` 复刻「按 cwd 裁剪 sessionIds」），在临时沙箱里跑完整迁移流程 | 只在 `%TEMP%\wm-test-*` 里读写，结束即删 |
| `host.mjs` | 用假的 `webServer` / `sessionPersistence` / `workspaceRegistry` 起 Host 半，校验写接口的同源门禁（非 POST / 非 JSON / 跨站 / 跨源 / `allowCrossSite` 逃生舱）与崩溃遗留状态收敛（`running` → `failed`、临时状态文件清理） | 只在 `%TEMP%\wm-host-*` 里读写，结束即删 |
| `real-data.mjs` | 校验 projectKey 推导与真实 sessions 目录一致、frame0 改写只动第 1 帧、`planMigration` 在真实注册表 + 真实会话上的落点/会话/子工作区映射 | **只读**，不写任何 DSH 数据；找不到数据自动跳过 |

`real-data.mjs` 默认读 `~/.dsh`，可用 `DSH_HOME` 环境变量覆盖。

覆盖的场景：目标目录非空 + 落点新建、自定义落地名、落点已存在且为空、非空落点拒绝、
落点 = 源拒绝、目标在源内部拒绝、非法落地名拒绝、落点撞上另一个已注册工作区拒绝、
目标目录不存在自动新建、会话被占用时排队 / 整体拒绝、复制语义与删除原工作区的门禁、
会话 `cwd` 改写 + 帧数与 frame0 之外字节不变、注册表路径更新且会话不被裁剪、
失败回滚无残留（目标位置已有同名会话目录时拒绝且不误删、注册表阶段失败后全部会话回滚 + 投影缓存还原 +
落点与 `work/` 清空）、成功后无残留（`work/` 目录、被搬空的旧 projectKey 目录）。
