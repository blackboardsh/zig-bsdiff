import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, createReadStream, mkdirSync, openSync, readSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { resolve, join } from 'node:path';

// Both CPU architectures benchmark these exact ARM application bytes. The
// application is never extracted or executed. A changed canary fails the hash
// check instead of silently changing the workload between benchmark runs.
const source = {
  version: '2.0.9-beta.17',
  buildHash: '3oxbxyg49t0ij',
  url: 'https://electrobun-artifacts.blackboard.sh/kitchen/canary-linux-arm64-ElectrobunKitchenSink-canary.tar.zst',
  checksumSource: 'https://electrobun-artifacts.blackboard.sh/kitchen/canary-linux-arm64-checksum.json',
  sha256: 'd706c9eb542fdcf518ead13d1ac0646bfa1546fd958a32abb792f3d7ed2d45f4',
  bytes: 858900480,
};
const directory = resolve(process.argv[2] ?? 'benchmark-fixtures');
mkdirSync(directory, { recursive: true });
const archive = join(directory, 'kitchen.tar.zst');
const oldFile = join(directory, 'old.bin');
const newFile = join(directory, 'new.bin');
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

execFileSync('curl', ['--fail', '--location', '--retry', '3', '--connect-timeout', '30', '--max-time', '300', '--output', archive, source.url], { stdio: 'inherit' });
const output = openSync(oldFile, 'w');
try {
  execFileSync('zstd', ['--decompress', '--stdout', archive], { stdio: ['ignore', output, 'inherit'], timeout: 120000 });
} finally {
  closeSync(output);
}
assert.equal(statSync(oldFile).size, source.bytes, 'Pinned Kitchen tar size');
assert.equal(await digest(oldFile), source.sha256, 'Pinned Kitchen tar SHA-256');
copyFileSync(oldFile, newFile);

// Sparse edits retain the real application's distribution and suffix workload
// while making the new input independent of a later Electrobun release.
const mutation = { algorithm: 'xor-64-bytes-every-16MiB-v1', start: 4096, stride: 16 * 1024 * 1024, width: 64 };
const file = openSync(newFile, 'r+');
let editCount = 0;
try {
  const bytes = Buffer.alloc(mutation.width);
  for (let offset = mutation.start; offset + bytes.length <= source.bytes; offset += mutation.stride) {
    assert.equal(readSync(file, bytes, 0, bytes.length, offset), bytes.length);
    for (let index = 0; index < bytes.length; index++) bytes[index] ^= ((editCount + index) % 255) + 1;
    assert.equal(writeSync(file, bytes, 0, bytes.length, offset), bytes.length);
    editCount++;
  }
} finally {
  closeSync(file);
}
const manifest = {
  source,
  mutation: { ...mutation, editCount },
  old: { file: 'old.bin', bytes: source.bytes, sha256: source.sha256 },
  new: { file: 'new.bin', bytes: statSync(newFile).size, sha256: await digest(newFile) },
};
assert.equal(manifest.new.sha256, 'c6acc81634b73e40fcb10b547e85c0b7d11159f7ee0a8486f1d969832d6c35b7', 'Deterministic updated fixture SHA-256');
writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
