import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const OPENMP_SOURCE = {
  version: '22.1.8',
  commit: 'ca7933e47d3a3451d81e72ac174dcb5aa28b59d1',
  url: 'https://github.com/llvm/llvm-project/releases/download/llvmorg-22.1.8/llvm-project-22.1.8.src.tar.xz',
  prefix: 'llvm-project-22.1.8.src',
  archiveSha256: '922f1817a0df7b1489272d18134ee0087a8b068828f87ac63b9861b1a9965888',
  // Hash of sorted [relative path, file SHA-256] pairs for these exact trees.
  // Generated from the checksum-verified upstream release archive.
  treeSha256: '2a99263456e344bd36db9f9436ec65129f69e8c5ab2598c1386af95c3154e1e6',
  members: ['openmp', 'cmake', 'LICENSE.TXT'],
};

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const fileSha256 = path => sha256(readFileSync(path));

export function treeSha256(directory) {
  const files = [];
  function visit(path, relative = '') {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(join(path, entry.name), name);
      else if (entry.isFile()) files.push([name, fileSha256(join(path, entry.name))]);
      else throw new Error(`Unexpected source file type: ${name}`);
    }
  }
  visit(directory);
  files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return sha256(JSON.stringify(files));
}

function download(url, destination) {
  execFileSync('curl', ['--fail', '--location', '--retry', '3', '--output', destination, url], { stdio: 'inherit' });
}

export function ensureOpenmpSource(directory, { archivePath, source = OPENMP_SOURCE, fetchArchive = download } = {}) {
  try {
    if (treeSha256(directory) === source.treeSha256) return false;
  } catch { /* A missing or modified source tree needs a verified refresh. */ }
  mkdirSync(dirname(directory), { recursive: true });
  const temporary = mkdtempSync(join(dirname(directory), '.openmp-source-'));
  let preserveTemporary = false;
  try {
    const archive = archivePath ?? join(temporary, 'source.tar.xz');
    if (!archivePath) fetchArchive(source.url, archive);
    if (fileSha256(archive) !== source.archiveSha256) throw new Error('OpenMP archive checksum mismatch');
    const candidate = join(temporary, 'candidate');
    mkdirSync(candidate);
    execFileSync('tar', ['-xJf', archive, '--strip-components=1', '-C', candidate,
      ...source.members.map(member => `${source.prefix}/${member}`)], { stdio: 'inherit' });
    if (treeSha256(candidate) !== source.treeSha256) throw new Error('OpenMP source tree checksum mismatch');
    const previous = join(temporary, 'previous');
    const hadPrevious = existsSync(directory);
    if (hadPrevious) renameSync(directory, previous);
    try {
      renameSync(candidate, directory);
    } catch (error) {
      if (hadPrevious) {
        try { renameSync(previous, directory); }
        catch (restoreError) {
          preserveTemporary = true;
          throw new AggregateError([error, restoreError], `Previous OpenMP source remains at ${previous}`);
        }
      }
      throw error;
    }
    return true;
  } finally {
    if (!preserveTemporary) rmSync(temporary, { recursive: true, force: true });
  }
}
