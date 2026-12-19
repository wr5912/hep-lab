import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { dockerBridgeAddress } from './local-docker-bridge.mts'

test('验收使用当前 Docker daemon 的网桥和内核网关', t => {
  const gateway = '192.0.2.35'
  const network = {
    Driver: 'bridge',
    Scope: 'local',
    Options: { 'com.docker.network.bridge.name': 'hep-test-br0' },
    IPAM: { Config: [{ Gateway: '2001:db8::1' }, { Gateway: gateway }] },
  }
  let verifiedInterface = 'hep-test-br0'
  let verifiedAddress = gateway
  const commands = t.mock.method(childProcess, 'execFileSync', (file, args) => {
    if (file === 'docker') {
      assert.deepEqual(args, ['network', 'inspect', 'bridge', '--format', '{{json .}}'])
      return JSON.stringify(network)
    }
    assert.equal(file, 'ip')
    assert.deepEqual(args, ['-j', '-4', 'addr', 'show', 'dev', verifiedInterface])
    return JSON.stringify([{ ifname: verifiedInterface, addr_info: [{ family: 'inet', local: verifiedAddress }] }])
  })
  syncBuiltinESMExports()
  t.after(() => { commands.mock.restore(); syncBuiltinESMExports() })

  assert.equal(dockerBridgeAddress(), gateway)
  verifiedAddress = '192.0.2.36'
  assert.throws(dockerBridgeAddress, /网关与 hep-test-br0 本机地址不一致/)

  delete network.Options['com.docker.network.bridge.name']
  verifiedInterface = 'docker0'
  verifiedAddress = gateway
  assert.equal(dockerBridgeAddress(), gateway)
})
