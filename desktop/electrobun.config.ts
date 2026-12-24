import type { ElectrobunConfig } from 'electrobun';
import { version } from '../package.json';

export default {
  app: { name: 'Pimote', identifier: 'com.pimote.desktop', version },
  build: {
    mainProcess: 'bun',
    copy: { 'shell/*': 'views/shell', '../client/static/pwa/icon-192.png': 'views/shell/icon.png' },
    bun: { entrypoint: 'main.ts' },
    win: { icon: 'pimote.ico' },
    linux: { icon: '../client/static/pwa/icon-512.png' },
    mac: { bundleMode: 'expanded', createDmg: false },
  },
  runtime: { exitOnLastWindowClosed: false, rpcTransport: 'native' },
} satisfies ElectrobunConfig;
