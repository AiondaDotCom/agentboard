import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { askHidden } from '../src/hidden-input.js';

const terminal = (): { input: PassThrough & { isTTY: boolean }; output: PassThrough; seen: () => string } => {
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => { text += chunk.toString(); });
  return { input: Object.assign(new PassThrough(), { isTTY: true }), output, seen: () => text };
};

describe('a secret typed in the terminal', () => {
  it('is never shown, also not after a correction', async () => {
    const { input, output, seen } = terminal();
    const answer = askHidden('Admin key: ', input, output);
    input.write('secretX');
    input.write('\u007f');
    input.write('-key \r');
    expect(await answer).toBe('secret-key');
    expect(seen()).toBe('Admin key: \n');
  });

  it('can be cancelled, and can come from a pipe', async () => {
    const { input, output } = terminal();
    const cancelled = askHidden('Admin key: ', input, output);
    input.write('sec\u0003');
    await expect(cancelled).rejects.toThrow('Cancelled');
    const pipe = new PassThrough();
    pipe.end('from-a-file\n');
    expect(await askHidden('Admin key: ', pipe, output)).toBe('from-a-file');
  });
});
