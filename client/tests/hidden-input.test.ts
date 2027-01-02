import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { askHidden, readLine } from '../src/hidden-input.js';

const terminal = (): { input: PassThrough & { isTTY: boolean }; output: PassThrough; seen: () => string } => {
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => { text += chunk.toString(); });
  return { input: Object.assign(new PassThrough(), { isTTY: true }), output, seen: () => text };
};

describe('a secret typed in the terminal', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['xterm-256color', 'dumb'])('is never shown, also not after a correction (TERM=%s)', async (term) => {
    vi.stubEnv('TERM', term);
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
    await expect(askHidden('Admin key: ', pipe, output)).rejects.toThrow('Cancelled');
  });

  it('leaves the lines after it to the next question', async () => {
    const { output } = terminal();
    const pipe = new PassThrough();
    pipe.write('finger');
    const first = readLine(pipe);
    pipe.write('print ü\r\nadmin-key\nlast');
    expect(await first).toBe('fingerprint ü');
    expect(await askHidden('Admin key: ', pipe, output)).toBe('admin-key');
    pipe.end();
    expect(await readLine(pipe)).toBe('last');
    expect(await readLine(pipe)).toBeUndefined();
    const empty = new PassThrough();
    empty.end();
    expect(await readLine(empty)).toBeUndefined();
    const broken = new PassThrough();
    const failed = readLine(broken);
    broken.destroy(new Error('gone'));
    await expect(failed).rejects.toThrow('gone');
  });
});
