import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

// Crash after a real durable replacement, not after an arbitrary delay in server startup.
const replace = fs.rename;
fs.rename = async (from, to) => {
  await replace(from, to);
  if (['user-profiles.json', 'conversation-metadata.json', 'federation-profiles.json', 'apps.json', 'conversation-change-history'].includes(basename(to))) {
    process.kill(process.pid, 'SIGKILL');
  }
};
syncBuiltinESMExports();
