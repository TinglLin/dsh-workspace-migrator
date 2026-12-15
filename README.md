# dsh-workspace-migrator

DeepSeek Harness（DSH）的工作区迁移插件：把一个工作区文件夹（连同子工作区与会话）**整体复制**到新路径，自动改写会话头 `cwd`、会话存储目录、工作区注册表路径与投影缓存。迁移成功后可选择删除原工作区文件；任何一步失败都会回滚。

> 仅支持 Windows 与 DSH 0.3.x。迁移前请先阅读[插件说明](plugin/README.md)中的落点规则、硬约束与已知限制。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`plugin/`](plugin/) | 可安装的 DSH 组合包（bundle）：`package.json`、`cordis.patch.yml`、Host/Client 代码与图标 |
| [`test/`](test/) | 沙箱端到端、Host 接口与真实数据只读回归脚本 |
| [`ARCHIVE.md`](ARCHIVE.md) | 项目起因、设计取舍与验证记录 |
| [`plugin/README.md`](plugin/README.md) | 安装方式、功能规则、HTTP 接口与已知限制 |

## 安装

要求 Windows、DSH 0.3.x（`engines.dsh` 为 `^0.3.0-rc.2`）、Node 22.15+。`plugin/lib/` 是已经提交的 JavaScript 产物，不需要构建，也没有安装期脚本。

```powershell
dsh plugin --profile desktop add --% "dsh-workspace-migrator@git+https://github.com/TinglLin/dsh-workspace-migrator.git#v0.1.0&path:/plugin"
```

上面是 Windows PowerShell 写法，`--%` 让含 `&path:/plugin` 的标识原样传给 pnpm；在 cmd.exe 中去掉 `--%`、保留双引号即可。将 `desktop` 换成实际使用的 profile 名；需要严格复现时，把 `v0.1.0` 换成对应的完整 40 位提交 SHA。也可以在插件页安装本地目录或 tarball，详见[插件安装说明](plugin/README.md#安装)。

> 尚未发布到 npm。在正式发布前，请不要直接执行 `dsh plugin add dsh-workspace-migrator`。

## 自测

需要 Node 22.15+（使用内置 `zlib` 的 zstd 支持）。在仓库根目录执行：

```powershell
node test/e2e.mjs        # 沙箱端到端，不碰真实 DSH 数据
node test/host.mjs       # Host 半：同源校验与崩溃遗留状态收敛
node test/real-data.mjs  # 对 ~/.dsh 的只读回归，找不到数据自动跳过
```

各脚本的作用与副作用见 [`test/README.md`](test/README.md)。

## 许可

[MIT](plugin/LICENSE)
