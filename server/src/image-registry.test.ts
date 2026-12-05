import { describe, expect, it } from 'vitest';
import { MAX_IMAGE_BASE64_LENGTH } from '../../shared/dist/index.js';
import { getRegisteredImage, registerImage, resolveImageInputs } from './image-registry.js';

describe('image registry', () => {
  it('registers one content-addressed path and resolves it for the pi prompt API', async () => {
    const bytes = Buffer.from('unique-prompt-image');
    const url = registerImage('image/webp', bytes);
    expect(url).toMatch(/^\/i\/[a-f0-9]{64}$/);
    expect((await getRegisteredImage(url!.slice('/i/'.length)))?.buffer).toEqual(bytes);
    await expect(resolveImageInputs([url!])).resolves.toEqual([{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/webp' }]);
  });

  it('continues to accept legacy data URLs from native clients', async () => {
    await expect(resolveImageInputs(['data:image/png;base64,AQIDBA=='])).resolves.toEqual([{ type: 'image', data: 'AQIDBA==', mimeType: 'image/png' }]);
  });

  it('counts repeated registered images against the default prompt limit', async () => {
    const bytes = Buffer.alloc(Math.floor((MAX_IMAGE_BASE64_LENGTH * 3) / 4), 0x59);
    const url = registerImage('image/png', bytes);
    if (!url) {
      throw new Error('Expected a registered image');
    }
    await expect(resolveImageInputs([url, url, url])).rejects.toThrow('Prompt images are too large in total');
  });

  it('counts references and inline data together including base64 padding', async () => {
    const bytes = Buffer.from([1, 2, 3, 4]);
    const url = registerImage('image/png', bytes);
    if (!url) {
      throw new Error('Expected a registered image');
    }
    const data = bytes.toString('base64');
    const input = [url, `data:image/png;base64,${data}`];
    await expect(resolveImageInputs(input, 2 * data.length - 1)).rejects.toThrow('Prompt images are too large in total');
    await expect(resolveImageInputs(input, 2 * data.length)).resolves.toEqual([
      { type: 'image', mimeType: 'image/png', data },
      { type: 'image', mimeType: 'image/png', data },
    ]);
  });

  it('rejects an expired reference instead of dispatching an empty image', async () => {
    await expect(resolveImageInputs([`/i/${'f'.repeat(64)}`])).rejects.toThrow('image_upload_expired');
  });
});
