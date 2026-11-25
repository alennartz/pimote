#!/usr/bin/env node

import { runCli } from '../server/dist/cli.js';

runCli().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
