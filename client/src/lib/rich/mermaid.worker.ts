import { renderDiagram } from './mermaid-render.js';

self.onmessage = ({ data }: MessageEvent<string>) => self.postMessage(renderDiagram(data));
