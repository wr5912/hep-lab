import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { isIP } from 'node:net'

/** 网关须同时出现在当前 Docker daemon 和本机内核的同一个网桥上。 */
export function dockerBridgeAddress() {
  const options = { encoding: 'utf8', timeout: 5000 } as const
  const network = JSON.parse(execFileSync('docker', ['network', 'inspect', 'bridge', '--format', '{{json .}}'], options))
  assert.ok(network.Driver === 'bridge' && network.Scope === 'local', '验收需要本机 Docker 默认 bridge')
  const interfaceName = network.Options?.['com.docker.network.bridge.name'] ?? 'docker0'
  assert.match(interfaceName, /^[a-zA-Z0-9_.-]{1,15}$/, 'Docker bridge 的本机网卡名称无效')
  const gateways = (network.IPAM?.Config ?? []).flatMap((item: { Gateway?: string }) =>
    item.Gateway && isIP(item.Gateway) === 4 ? [item.Gateway] : [])
  assert.equal(gateways.length, 1, 'Docker 默认 bridge 未登记唯一 IPv4 网关')
  const gateway: string = gateways[0]
  const addresses = JSON.parse(execFileSync('ip', ['-j', '-4', 'addr', 'show', 'dev', interfaceName], options))
  assert.ok(addresses.some((item: { ifname: string; addr_info: { family: string; local: string }[] }) =>
    item.ifname === interfaceName && item.addr_info.some(address => address.family === 'inet' && address.local === gateway)),
  `Docker 默认 bridge 网关与 ${interfaceName} 本机地址不一致`)
  return gateway
}
