import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { isIP } from 'node:net'

/** docker0 即使没有运行中的容器，内核仍保留其已配置的网关地址。 */
export function dockerBridgeAddress() {
  const options = { encoding: 'utf8', timeout: 5000 } as const
  const configs = JSON.parse(execFileSync('docker', ['network', 'inspect', 'bridge', '--format', '{{json .IPAM.Config}}'], options))
  const addresses = JSON.parse(execFileSync('ip', ['-j', '-4', 'addr', 'show', 'dev', 'docker0'], options))
  const gateways = configs.flatMap((item: { Gateway?: string }) => item.Gateway && isIP(item.Gateway) === 4 ? [item.Gateway] : [])
  assert.equal(gateways.length, 1, 'Docker 默认 bridge 未登记唯一 IPv4 网关')
  const gateway: string = gateways[0]
  assert.ok(addresses.some((item: { ifname: string; addr_info: { family: string; local: string }[] }) =>
    item.ifname === 'docker0' && item.addr_info.some(address => address.family === 'inet' && address.local === gateway)),
  'Docker 默认 bridge 网关与 docker0 本机地址不一致')
  return gateway
}
