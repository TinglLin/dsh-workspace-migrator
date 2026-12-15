# 工作区迁移插件 · 归档说明

> 归档日期：2026-12-15。插件本体与用法见 [`README.md`](README.md)，自测见 [`test/README.md`](test/README.md)。

## 一、起因：手动迁移工作区把 DSH 弄挂了（2026-12-14）

把 `C:\Workspace\01_Projects\dsh-workspace` 手动迁到 `C:\Workspace\01_Projects\00_Agent\00_dsh\dsh-workspace`
（`zyl-workspace` 同理）之后，DSH 打开工作区报错（workspace / create 服务不可用）。三层根因：

1. **会话头 `cwd` 与目录不一致**：`~/.dsh/sessions` 下的目录被改成了新路径的 projectKey，但 session 头里的
   `cwd` 仍是旧路径 → `sessionPersistence` 起不来 → `workspaceController` / `sessionController` 全部 unavailable。
   修复：改写 22 个 session 头 `cwd`，并修 `pnpm-lock.yaml` 里 4 处 `link:` 旧路径。
2. **会话日志被整包重压缩**（修复时自己踩的坑）：日志是「多个独立 zstd 帧拼接」的容器，第 1 帧必须恰好是一行
   header、每帧必须结束在记录边界。整包压成一帧会被官方判为损坏并**静默不显示会话**（22 个会话在侧边栏消失且不报错）。
   修复：按「一行一帧」重编码（首帧 = header，带 checksum），并同步 22 份
   `storages/session_projcache/sessions/*.json` 的 `identity.cwd` / `workingDirectory`（不改的话侧边栏拿不到标题）。
3. **注册表 `mutate()` 裁剪 `sessionIds`**：它按「会话 cwd 是否等于工作区 path」裁剪，故障期「账本」记录里的
   `session-57c328fb` 被永久裁掉 → 显示成「未分组」。修复：把该 id 追加回「账本」记录。

当时的备份已全部移入回收站：`sessions-backup-20261214`、`sessions-frames-backup-20261214`、
`storages/session_projcache-backup-20261214`、`storages/workspace.json.bak-20261214`、
`sessions-manager-move-backup`（官方插件留下的空目录）。

## 二、插件：dsh-workspace-migrator

- 位置：`dsh-workspace\dsh-workspace-migrator\`（仓库根即包根）。归档时以 `link:` 依赖登记在
  `~/.dsh/profiles/desktop/package.json`；发布后改为从 GitHub 固定提交安装。
- 只有一个功能：把一个工作区文件夹（连同子工作区与会话）**整体复制**到「目标目录\落地文件夹名」。
  会话头 `cwd`、会话存储目录、注册表路径、投影缓存全部自动改写，侧边栏免重启生效。
- 落点规则、拒绝项与警告见 `README.md` 的规则表；要点：目标目录只当父目录（可非空），
  **落点必须不存在或为空**；目标是源内部 / 落点等于源 / 落点非空 / 落点撞上另一个工作区 一律拒绝。
- 交互：「预检」只读（不复制、不搬会话、不改注册表、不写状态文件），完成后明确显示通过 / 失败；
  「开始迁移」默认置灰，**只有预检通过才高亮可点**；改动任一输入即作废预检结果。
  迁移成功后才出现「删除原工作区文件」（永久删除，带二次确认）。
- 硬约束（来自宿主机制，绕不开）：
  1. 被 DSH 打开过的会话写权限占用到进程退出 → 插件先全量探测，任一被占用就整体拒绝，可排队到重启后自动完成；
  2. 会话日志只能改写 frame0，其余帧逐字节保留（整包重压缩 = 会话静默消失）；
  3. 注册表实体没有 `path` setter，只有 `mutate()`，且会按 cwd 裁剪 `sessionIds` → 必须先搬会话、再改 path。
- **不新增、不删除任何会话**：只做「会话目录整体 `rename` 到新 projectKey + 改写每代日志 frame0 的 `cwd`」。
  投影缓存只改写路径（只有 JSON 解析失败的坏文件才会删掉让宿主重建）。
- **不留残留**：
  - 成功：清掉 `work/stage`、`work/backup` 与 `work/` 目录本身，并删掉被搬空的旧 projectKey 目录；
  - 失败：会话目录改回原位、投影缓存还原、删掉落点里本次复制的条目（落点 / 目标目录若是我们新建且已空也一并删）、
    清掉 `work/`；
  - 两种刻意保留的例外：续跑记录的落点内容不回删；`work/backup` 里若还有没回滚回去的会话副本（唯一副本）不删，只在记录里留说明；
  - 目标位置若已存在同名会话目录，直接拒绝（`WM_TARGET_EXISTS`），**不覆盖也不删除**。

## 三、验证

- `test/e2e.mjs`：沙箱端到端（假 persistence / registry 复刻官方行为），覆盖落点语义、各类拒绝项、
  复制语义、删除门禁、帧改写、注册表不被裁剪、会话占用排队，以及失败回滚无残留（同名目标目录拒绝且不误删、
  注册表阶段失败后全部会话回滚 + 投影缓存还原 + 落点与 `work/` 清空）与成功后无残留。
- `test/host.mjs`：Host 半接口自测（假 webServer / persistence / registry），覆盖写接口同源门禁
  （非 POST / 非 JSON / 跨站 / 跨源 / `allowCrossSite` 逃生舱）与崩溃遗留状态收敛（`running` → `failed`、临时状态文件清理）。
- `test/real-data.mjs`：真实数据只读回归（projectKey 推导、frame0 改写、预检映射）。
- 归档前三个脚本均全过（e2e 67 / host 13 / real-data 29，0 FAIL）；插件 6 个源文件语法检查通过。

## 三·五、发布准备（2026-12-15 补）

- `package.json`：去掉 `private`，补 `license` / `keywords` / `author` / `publishConfig.access=public`；
  `repository.url` 指向 `https://github.com/TinglLin/dsh-workspace-migrator`（v0.1.1 起包位于仓库根目录），
  并声明 `engines.dsh = ^0.3.0-rc.2`、`engines.node = >=22.15.0`。
- 新增 `LICENSE`（MIT）；`npm pack --dry-run` 清单 11 个文件（LICENSE / README / cordis.patch.yml /
  icon.svg / index.js / lib 5 个 / package.json），`test/` 与 `ARCHIVE.md` 不会进包。
- 安全加固：写接口（plan / migrate / delete-source / dismiss）只接受同源 POST + JSON
  （405 / 415 / 403 `WM_CROSS_SITE` / 403 `WM_CROSS_ORIGIN`）；`cordis.patch.yml` 里 `allowCrossSite: true` 可关闭（不建议）。
- 崩溃恢复：启动时把遗留的 `running` 记录标记为 `failed` 并提示去 `work/backup` 核对（不自动回滚，避免二次破坏）。
- 已在隔离的临时 profile 中从 GitHub 安装固定提交并通过 `--dump-config` 验证；`v0.1.0` 的包位于子目录，插件页直接填仓库地址无法安装，`v0.1.1` 已把包移到仓库根解决。

## 四、当前状态与遗留

- 「测试用工作区」用新语义从 `C:\Workspace\01_Projects\00_Agent\00_dsh\sessions` 迁到
  `C:\Workspace\01_Projects\测试用工作区`（记录状态 `done`）。这两个目录**都已手动删除**，
  所以该条记录指向的路径已不存在（记录本身保留，可在面板上「移除记录」）。
- 迁移记录 2 条（`done` + `source-deleted`），存在 `~/.dsh/workspace-migrator/state.json`；`work/` 不存在（迁移结束即清）。
- 会话盘点后清理了 6 个孤儿会话（`cwd` 不在任何已注册工作区下）+ 对应投影缓存 + 因此变空的 5 个 projectKey 目录，
  全部进回收站、未做备份；`~/.dsh/sessions` 现有 57 个会话。
- `global.archivedSessionIds` 里仍有 2 个 id 指向已删除的孤儿会话（`session-6e1805f6-…`、`session-fe8d1845-…`），
  宿主会忽略未知 id，无害；要清掉的话需在 DSH 关闭时改 `storages/workspace.json`（运行中改会被内存态覆盖）。
- 父目录 `dsh-workspace` 是 git 仓库，但其 `.gitignore` 忽略了整个 `00_dsh/dsh-workspace/`；
  `dsh-workspace-migrator/` 已单独初始化为独立 Git 仓库（`main` 分支，`v0.1.0`、`v0.1.1` 标签），与父仓库互不影响。

## 五、经验（别再踩）

- 会话日志永远不要整包重压缩；只改 frame0，改完自检帧数与尾部字节。
- 改工作区注册表 `path` 之前，先把会话搬到新 `cwd`，否则 `sessionIds` 会被永久裁掉。
- 「手动挪文件夹」不会同步 `cwd` / 注册表 / 投影缓存，会话会立刻掉出分组——移动工作区请用插件。
- DSH 插件页的 GitHub 仓库安装要求 `package.json` 位于仓库根；包放在子目录时用 GUI 安装会报 `ERR_PNPM_FETCH_404`。
- pnpm 移除以 `link:` 安装的依赖时会清空被链接的源目录；唯一源码必须先入库，尽量用 tarball 或独立测试 profile 试装。
