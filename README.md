# dsh-workspace-migrator

DSH 本机插件：把一个工作区文件夹（连同它的子工作区与会话）**整体复制**到「目标目录\落地文件夹名」。
会话头的 `cwd`、会话存储目录、工作区注册表路径、投影缓存全部自动改写，
侧边栏**无需重启**即可看到迁移后的分组；迁移成功后才会出现「删除原工作区文件」。

只有这一个功能：本地迁移。没有云端、没有后台任务、没有自动清理。

## 仓库结构

仓库根目录就是 DSH 组合包（bundle）的包根，GitHub 仓库地址可直接用于安装。

| 路径 | 内容 |
| --- | --- |
| `package.json`、`cordis.patch.yml`、`index.js`、`icon.svg`、`lib/` | 可安装的 DSH 插件：清单、配置层、Host/Client 代码与图标；`lib/` 是随仓库提交的运行产物，免构建 |
| `test/` | 沙箱端到端、Host 接口与真实数据只读回归脚本 |
| `ARCHIVE.md` | 项目起因、设计取舍与验证记录 |

## 落点语义与规则

目标目录只当**父目录**，工作区文件夹整体放进去：

```
源：      C:\Workspace\01_Projects\测试用工作区
目标目录：C:\Workspace\01_Projects\00_Agent\00_dsh
落地名：  测试用工作区
落点：    C:\Workspace\01_Projects\00_Agent\00_dsh\测试用工作区   ← 整个文件夹搬进去
```

| 规则 | 说明 |
| --- | --- |
| 目标目录 | 可以已存在、可以非空；不存在则自动新建 |
| 落点（目标目录\落地名） | **必须不存在或为空目录** |
| 落地名 | 缺省取源目录名；源路径本身是已注册工作区时面板默认填工作区标题，可在面板里改 |
| 拒绝 | 落点 = 源；目标目录或落点位于源内部（会把自己复制进自己）；源位于落点内部；落点已存在且非空；落点正好是另一个已注册工作区的路径；落地名不合法 |
| 警告（不拦） | 落点位于另一个已注册工作区内部 / 另一个已注册工作区位于落点内部 |

迁移后工作区路径是落点，目标目录下的其它工作区是它的**兄弟**而不是子工作区。

## 预检与迁移严格分离

- **「预检」只做检查**：只调用只读的 `/workspace-migrator/plan`（`stat` / `readdir` / `sp.list()` / 定位会话 / 统计体积），
  **不复制文件、不搬会话、不改注册表、不写状态文件**。完成后明确显示「预检通过」或「预检失败」。
- **「开始迁移」默认置灰不可交互**，只有预检通过才高亮可点；预检失败同样保持置灰。
- 改动工作区或目标路径后，上一次预检结果立即作废，必须重新预检。
- 预检会把「有会话无法在磁盘上定位」判为**失败**（这种情况正式迁移必然被拒绝）。
- 预检**不**检查会话是否正被 DSH 打开（那需要探测写所有权，属于有副作用的操作）；
  正式开始时若会话被占用，会自动排队到重启后完成。

## 它到底改了什么

一次迁移分 5 步，每一步失败都会整体回滚：

| 步骤 | 动作 | 说明 |
| --- | --- | --- |
| 1 预检 | 校验落点、列出受影响会话与子工作区 | 落点必须不存在或为空目录；不能互相嵌套 |
| 2 写探测 | 对每个会话 `open(id,'write')` 探测 | 有会话被 DSH 打开（写权限被占用）就整体拒绝 |
| 3 复制 | 源目录 → 落点（递归，符号链接保持为链接） | **复制**迁移，原目录保留 |
| 4 搬会话 | 源会话目录整目录移出 sessions 根 → 改写 frame0 `cwd` → 落到新 projectKey 目录 | 只重写第 1 帧，其余帧逐字节不变 |
| 5 注册表 | `replaceHeaderIndex()` → 逐个实体 `mutate()` 改 `path` → `rebuildEntities()` | 免重启刷新侧边栏 |

另外会同步 `storages/session_projcache/sessions/*.json` 里的旧路径
（不改的话迁移后侧边栏拿不到标题）。

## 硬约束（来自宿主机制，不是插件能绕开的）

1. **被 DSH 打开过的会话会一直占用写权限**，直到 agent 卸载（多数情况是进程退出）。
   所以「当前正在看的会话」搬不动。插件的做法是：**先全部探测，任何一个被占用就整体拒绝**，
   并可排队到下次启动自动完成（启动后 30 秒内重试 6 次）。
2. **不能整包重压缩日志**。会话日志是「多个独立 zstd 帧拼接」的容器，
   第 1 帧必须恰好是一行 header。整包压成一帧会被官方判为损坏并**静默不显示会话**
   （本仓库就是踩了这个坑才写的这个插件）。
3. 注册表实体没有 `path` setter，只能走 `mutate()` 这条唯一写路径；
   `mutate()` 会按「会话 cwd 是否等于工作区 path」裁剪 `sessionIds`，
   所以必须**先搬会话、再改 path**，否则会话会被永久裁掉。

## 安装

环境要求：Windows、DSH 0.3.x（提供 `webServer` / `workspaceRegistry` / `sessionPersistence`；当前声明兼容 `^0.3.0-rc.2`）、Node 22.15+。

`lib/` 已是可运行的 JavaScript，不需要构建，也没有安装期脚本。

### 从 GitHub 安装

在 DSH 侧边栏打开「插件」，添加 Git 仓库并填入仓库地址：

```text
https://github.com/TinglLin/dsh-workspace-migrator
```

也可以使用命令行（把 `desktop` 换成实际使用的 profile 名）：

```powershell
dsh plugin --profile desktop add "github:TinglLin/dsh-workspace-migrator#v0.1.1"
```

`#v0.1.1` 是版本标签；需要严格复现时换成对应的完整 40 位提交 SHA。`#main` 会安装最新代码，但上游后续提交会改变安装内容。如果本机无法直接访问 GitHub HTTPS，可改用 SSH 地址 `git+ssh://git@github.com/TinglLin/dsh-workspace-migrator.git#<提交 SHA>`。

> `v0.1.1` 起插件位于仓库根目录；早期的 `v0.1.0` 把包放在 `plugin/` 子目录，不能被插件页的仓库地址直接识别。

### 离线 tarball 安装

```powershell
pnpm pack
dsh plugin --profile desktop add "<仓库路径>\dsh-workspace-migrator-0.1.1.tgz"
```

安装后在侧边栏的「插件」页能看到 `dsh-workspace-migrator`，设置面板会出现「工作区迁移」区块。

> 目前尚未发布到 npm。在 npm 发布之前不要直接执行 `dsh plugin add dsh-workspace-migrator`（它会去 npm registry 查找）。

### 本地开发

本地开发可以直接链接仓库根目录（`node_modules` 里是 junction，改代码后重启 DSH 即生效）：

```json
"dsh-workspace-migrator": "link:<仓库路径>"
```

> **谨慎使用 `link:`**：实测 pnpm 在移除以 `link:` 安装的插件时，会一并清空被链接的源目录。请先提交源码，使用独立的测试 profile，或只安装 `pnpm pack` 生成的 tarball；不要把唯一源码副本通过 `link:` 挂进日常使用的 profile。

> 依赖的宿主服务：`webServer` / `workspaceRegistry` / `sessionPersistence`。
> Client 半零构建（手写 `window.__ModuleLoader__.load` 工厂包 + `React.createElement`，无 JSX）。

## HTTP 接口（同源）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/workspace-migrator/state` | 工作区列表 + 迁移记录 + 能力探测 |
| POST | `/workspace-migrator/plan` | 预检，不改任何东西；可传 `folderName`（落地文件夹名） |
| POST | `/workspace-migrator/migrate` | 发起迁移（异步执行，前端轮询 state）；可传 `folderName` |
| POST | `/workspace-migrator/delete-source` | 删除原工作区目录（仅 `done` 状态允许） |
| POST | `/workspace-migrator/dismiss` | 移除一条记录 |

迁移记录里同时保存 `targetPath`（目标目录）、`folderName`（落地名）与 `destPath`（落点）。
迁移状态：`running` → `done` / `failed` / `pending-restart`；删除原目录后为 `source-deleted`。
状态与工作目录落在 `~/.dsh/workspace-migrator/`（`state.json` + `work/`）。
`work/` 只在迁移过程中存在（暂存与回滚副本），迁移结束（成功或失败）都会清掉，目录本身也一并删除。

## 删除原工作区

只有迁移成功（`done`）才允许删除，并且删除前会复核：

- 落点目录必须存在
- 没有任何会话头还指向原路径
- 落点不在源目录内部（否则删源会连迁移结果一起删掉）

删除是**永久删除**（`fs.rm -r`），不进回收站；UI 上有二次确认。

## 回滚与残留

迁移过程中任何一步失败都会：

1. 把已搬走的会话目录改回原位（`sessions/<旧 projectKey>/<id>`），frame0 的 `cwd` 保持原值
2. 把本次复制到落点的顶层条目删掉；落点若是我们新建的且已变空，连落点一起删；
   目标目录若也是我们新建的且已变空，同样删掉（`rmdir` 只删空目录，不会碰同级其他内容）
3. 还原本次改写过的会话投影缓存
4. 清掉 `work/stage`、`work/backup`，并删掉变空的 `work/` 目录
5. 重新索引注册表

也就是说**失败后磁盘回到迁移前的样子**，不会留下半成品。

两种例外（都是刻意保留，避免丢数据）：

- **续跑场景**（重启后自动继续的记录）：落点里是上一轮复制的内容，不做自动清理，只在记录里留说明
- **回滚没成功**：`work/backup` 里若还留着没回滚回去的会话副本（唯一副本），不会删，并在记录里留说明

## 对会话数据的影响

插件**不新增、不删除任何会话**，只做两件事：把会话目录整体 `rename` 到新 projectKey 目录、
改写每一代日志 frame0 的 `cwd`。自测断言帧数不变、frame0 之外的字节逐位不变、
同一个会话 id 不会同时出现在两个 projectKey 目录下。

其他文件的变化：

- 投影缓存 `storages/session_projcache/sessions/<id>.json`：只改写路径；只有 JSON 解析失败（坏文件）才会删掉让宿主重建
- 被搬空的旧 projectKey 目录：成功后顺手删除（`rmdir`，只在空时删）
- 源工作区目录：复制迁移，源不动；只有你在面板上点「删除原工作区」才会被永久删除

## 自测

回归脚本在 `test/`：`e2e.mjs`（沙箱端到端，不碰真实数据）、
`host.mjs`（Host 半接口）与 `real-data.mjs`（真实数据只读回归，找不到数据自动跳过）。需要 Node 22.15+，在仓库根目录执行：

```powershell
node test/e2e.mjs
node test/host.mjs
node test/real-data.mjs
```

各脚本的作用与副作用见 [`test/README.md`](test/README.md)。

## 接口安全

写接口（`plan` / `migrate` / `delete-source` / `dismiss`）只接受**同源**调用，防止本机其它网页用伪造请求触发迁移或删除：

| 校验 | 不通过时 |
| --- | --- |
| 方法必须是 `POST` | 405 `WM_METHOD` |
| `content-type` 必须是 `application/json`（挡掉表单与 `no-cors` 简单请求） | 415 `WM_CONTENT_TYPE` |
| 带 `sec-fetch-site` 且不是 `same-origin` / `none` | 403 `WM_CROSS_SITE` |
| 同时带 `Origin` 与 `Host` 且主机不一致 | 403 `WM_CROSS_ORIGIN` |

`GET /workspace-migrator/state` 是只读接口，不做限制（跨源页面读不到响应体）。
如果你的部署形态确实需要跨源调用（面板被嵌到别的源里），可以在 `cordis.patch.yml` 的 `config` 里设
`allowCrossSite: true` 关闭上述校验——**不建议**。

## 崩溃恢复

进程在迁移中途被强杀时，记录会停在 `running`。插件启动时会把这些遗留记录标记为 `failed` 并写明「中途中断」，
方便你在面板上看到并决定是否重试。此时**不会自动回滚**：`work/backup` 里可能还有会话副本（插件不会删），需要人工核对。

## 已知限制

- 复制不保留文件权限位与时间戳（Windows 下无实际意义）
- 符号链接按原样复制为符号链接，不解引用
- 源目录文件数超过 20 万时，预检体积为估算值
- 迁移期间不要在 DSH 里打开目标工作区

## 许可

[MIT](LICENSE)
