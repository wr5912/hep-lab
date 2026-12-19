"""流式估算 Docker 导入所需的归档和展开空间。"""

import gzip
import io
import json
import shutil
import subprocess
import sys
import tarfile
import zipfile


CHUNK_BYTES = 1024 * 1024
ZSTD_COUNT = """
const {createZstdDecompress} = require('node:zlib');
const {pipeline} = require('node:stream/promises');
let bytes = 0;
pipeline(process.stdin, createZstdDecompress(), async chunks => {
  for await (const chunk of chunks) bytes += chunk.length;
}).then(() => console.log(bytes)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
"""


def zstd_size(source, node):
    with subprocess.Popen([node, '-e', ZSTD_COUNT], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as decoder:
        with decoder.stdin:
            shutil.copyfileobj(source, decoder.stdin, CHUNK_BYTES)
        result = decoder.stdout.read()
        if decoder.wait() != 0:
            raise ValueError('Docker 镜像层 zstd 解码失败')
    return int(result)


def expanded_size(archive, member, node):
    with io.BufferedReader(archive.extractfile(member)) as source:
        magic = source.peek(4)[:4]
        if magic.startswith(b'\x1f\x8b'):
            with gzip.GzipFile(fileobj=source) as expanded:
                return sum(len(chunk) for chunk in iter(lambda: expanded.read(CHUNK_BYTES), b''))
        if magic == b'\x28\xb5\x2f\xfd':
            return zstd_size(source, node)
    return member.size


def measure(bundle, name, node):
    expanded = 0
    has_manifest = False
    with bundle.open(name) as source, tarfile.open(fileobj=source, mode='r|') as archive:
        for member in archive:
            if not member.isfile():
                continue
            path = member.name.removeprefix('./')
            has_manifest |= path in {'manifest.json', 'index.json'}
            if path.startswith('blobs/sha256/') or path.endswith('/layer.tar'):
                expanded += expanded_size(archive, member, node)
    if not has_manifest:
        raise ValueError(f'Docker 镜像归档缺少清单：{name}')
    return {'archive': name, 'archiveBytes': bundle.getinfo(name).file_size, 'expandedBytes': expanded}


def main():
    node, path, *archives = sys.argv[1:]
    with zipfile.ZipFile(path) as bundle:
        images = [measure(bundle, name, node) for name in archives]
    print(json.dumps({'bytes': sum(image['archiveBytes'] + image['expandedBytes'] for image in images),
                      'images': images}, ensure_ascii=False))


if __name__ == '__main__':
    main()
