/**
 * dsh-workspace-migrator Host 入口。
 *
 * 保持一个稳定的小入口：真正的实现在 ./lib/host.js，
 * 这样以后替换实现时 cordis.patch.yml 里的 name 不用变。
 */
export { inject, apply } from './lib/host.js'
