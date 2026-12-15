import type { ElectrobunConfig } from 'electrobun';
import { version } from '../package.json';

export default {
  app: { name: 'Pimote', identifier: 'com.pimote.desktop', version },
  build: {
    mainProcess: 'bun',
    bun: { entrypoint: 'main.ts' },
    mac: { bundleMode: 'expanded', createDmg: false },
  },
  runtime: { exitOnLastWindowClosed: false, rpcTransport: 'native' },
} satisfies ElectrobunConfig;
