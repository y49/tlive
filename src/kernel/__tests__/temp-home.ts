import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// macOS 的 Unix socket 路径有字节上限，CI 的 TMPDIR 可能已经用完预算。
export function newHome(): string {
  const root = tmpdir();
  return mkdtempSync(join(process.platform === 'win32' || Buffer.byteLength(root) < 75 ? root : '/tmp', 'tv-'));
}
