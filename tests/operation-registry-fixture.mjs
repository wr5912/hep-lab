import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function dockerMountFixture(t, root) {
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
case "$*" in
  'container ls --all --quiet --no-trunc')
    if test -f "$OPERATION_TEST_MOUNTS"; then printf '%s\\n' test-stopped-id; fi ;;
  'container inspect --format {{json .Mounts}} test-stopped-id')
    cat "$OPERATION_TEST_MOUNTS" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
  const previous = { PATH: process.env.PATH, OPERATION_TEST_MOUNTS: process.env.OPERATION_TEST_MOUNTS }
  const mounts = join(root, 'mounts.json')
  process.env.PATH = bin + ':' + previous.PATH
  process.env.OPERATION_TEST_MOUNTS = mounts
  t.after(() => {
    process.env.PATH = previous.PATH
    if (previous.OPERATION_TEST_MOUNTS === undefined) delete process.env.OPERATION_TEST_MOUNTS
    else process.env.OPERATION_TEST_MOUNTS = previous.OPERATION_TEST_MOUNTS
  })
  return mounts
}
