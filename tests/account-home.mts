import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

/** 将系统账户查询隔离在验收子进程，产品入口仍使用同一账户查询。 */
export function privateAccountEnvironment(directory: string, home: string, environment: NodeJS.ProcessEnv, shellLookup = false): NodeJS.ProcessEnv {
  if (!isAbsolute(directory) || !isAbsolute(home)) throw new Error('验收账户主目录和证据目录必须是绝对路径')
  const preload = join(directory, 'private-account.cjs')
  writeFileSync(preload, `const os = require('node:os')
const userInfo = os.userInfo
const home = ${JSON.stringify(home)}
os.userInfo = options => {
  const info = userInfo(options)
  return { ...info, homedir: options?.encoding === 'buffer' ? Buffer.from(home) : home }
}
require('node:module').syncBuiltinESMExports()
`, { flag: 'wx', mode: 0o600 })
  const isolated = { ...environment, NODE_OPTIONS: [environment.NODE_OPTIONS, '--require=' + JSON.stringify(preload)].filter(Boolean).join(' ') }
  if (!shellLookup) return isolated

  // 兼容使用 getent 按 UID 查找主目录的独立包入口。其余 NSS 查询照常委托。
  const getent = ['/usr/bin/getent', '/bin/getent'].find(existsSync)
  if (!getent) throw new Error('独立包验收需要系统 getent')
  const uid = String(userInfo().uid)
  const entry = execFileSync(getent, ['passwd', uid], { encoding: 'utf8' }).trimEnd().split(':')
  if (entry.length !== 7 || entry[2] !== uid || /[:\r\n]/.test(home)) throw new Error('无法生成验收账户记录')
  entry[5] = home
  const tools = join(directory, 'private-account-bin')
  mkdirSync(tools, { mode: 0o700 })
  writeFileSync(join(tools, 'passwd'), entry.join(':') + '\n', { flag: 'wx', mode: 0o600 })
  writeFileSync(join(tools, 'getent'), [
    '#!/bin/sh',
    'if [ "$#" -eq 2 ] && [ "$1" = passwd ] && [ "$2" = ' + uid + ' ]; then',
    '  exec cat "$(dirname -- "$0")/passwd"',
    'fi',
    'exec ' + getent + ' "$@"',
    '',
  ].join('\n'), { flag: 'wx', mode: 0o700 })
  return { ...isolated, PATH: [tools, environment.PATH || process.env.PATH].filter(Boolean).join(delimiter) }
}
