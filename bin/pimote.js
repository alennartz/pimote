#!/usr/bin/env node

import { runCli } from '../server/dist/cli.js';

try {
  await runCli();
} catch (/** @type {unknown} */ error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
