import { mock } from 'node:test';
import { UserProfiles } from '../../server/dist/user-profiles.js';
import { main } from '../../server/dist/index.js';

// Stop real-data rehearsal at the last store load before profile GC, queue
// recovery, agents or a listener. The synthetic run covers the entire boot.
if (process.execPath !== '/node' || process.env.PIMOTE_UPGRADE_TMP !== process.cwd()) {
  throw new Error('Expected the offline sandbox');
}
mock.method(
  UserProfiles.prototype,
  'load',
  async function () {
    await this.load();
    process.exit(0);
  },
  { times: 1 },
);
await main({ loopback: true });
process.exit(1);
