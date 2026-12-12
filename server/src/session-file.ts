import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { parseSessionEntries } from '@earendil-works/pi-coding-agent';

export async function matchesSessionFile(path: string, sessionId: string, cwd?: string): Promise<boolean> {
  try {
    const file = await open(path, 'r');
    try {
      const decoder = new StringDecoder('utf8');
      const buffer = Buffer.allocUnsafe(4096);
      let pending = '';
      while (true) {
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        pending += bytesRead ? decoder.write(buffer.subarray(0, bytesRead)) : decoder.end();
        let newline = pending.indexOf('\n');
        while (newline !== -1 || (!bytesRead && pending.length > 0)) {
          const line = newline === -1 ? pending : pending.slice(0, newline);
          pending = newline === -1 ? '' : pending.slice(newline + 1);
          const entries = parseSessionEntries(line);
          if (entries.length > 0) {
            return entries[0]?.type === 'session' && entries[0].id === sessionId && (cwd === undefined || entries[0].cwd === cwd);
          }
          newline = pending.indexOf('\n');
        }
        if (!bytesRead) {
          return false;
        }
      }
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
