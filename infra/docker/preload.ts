// Warm APT in parallel on slow links. Only bytes with a SHA-256 from the
// signed APT index can enter its cache. All misses use the regular installer.
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
const args = process.argv.slice(2);
const list = execFileSync(
  'apt-get',
  [
    '--print-uris',
    '-o',
    'Acquire::ForceHash=SHA256',
    '--yes',
    '--no-install-recommends',
    'install',
    ...args,
  ],
  { encoding: 'utf8' },
)
  .split('\n')
  .filter((l) => l.startsWith("'"));
async function get(url: URL, size: number) {
  const buf = Buffer.alloc(size);
  let offset = 0;
  async function request() {
    while (offset < size) {
      const start = offset,
        end = Math.min(size, start + 1024 * 1024) - 1;
      offset = end + 1;
      for (let n = 1; ; n++) {
        try {
          const headers: Record<string, string> =
            size > 1048576 ? { Range: 'bytes=' + start + '-' + end } : {};
          const res = await fetch(url, { headers, signal: AbortSignal.timeout(90000) });
          if (!res.ok || (size > 1048576 && res.status !== 206)) {
            await res.body?.cancel();
            throw Error('Range unavailable');
          }
          const body = Buffer.from(await res.arrayBuffer());
          if (body.length !== end - start + 1) throw Error('Size mismatch');
          body.copy(buf, start);
          break;
        } catch (err) {
          if (n >= 3) throw err;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: size > 8000000 ? 8 : 2 }, request));
  return buf;
}
async function download() {
  for (;;) {
    const line = list.shift();
    if (!line) return;
    const [url, file, size, checksum] = line.split(' ');
    const origin = new URL(url.slice(1, -1));
    origin.protocol = 'https:';
    if (origin.hostname !== 'deb.debian.org' || basename(file) !== file)
      throw Error('Unexpected APT package');
    if (!checksum?.startsWith('SHA256:')) throw Error('No SHA256 in index');
    try {
      const buf = await get(origin, Number(size));
      if ('SHA256:' + createHash('sha256').update(buf).digest('hex') !== checksum)
        throw Error('Integrity check failed');
      await writeFile(join('/var/cache/apt/archives', file), buf, { flag: 'wx' });
      if (Number(size) > 5000000) console.log('Cached', file);
    } catch {
      console.log('Reserving for APT', file);
    }
  }
}
await Promise.all(Array.from({ length: 12 }, download));
