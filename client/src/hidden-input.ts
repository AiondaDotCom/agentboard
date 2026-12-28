import { createInterface } from 'node:readline';
import { Writable, type Readable } from 'node:stream';

/** Asks without showing what is typed: it would stay in the window of the terminal and in its scrollback. */
export function askHidden(question: string, input: Readable & { isTTY?: boolean }, output: Writable): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write(question);
    // Takes over the echo of the terminal and shows none of it
    const nowhere = new Writable({ write: (_chunk, _encoding, done): void => { done(); } });
    const lines = createInterface({ input, output: nowhere, terminal: input.isTTY === true });
    let answer: string | undefined;
    lines.once('line', (line) => { answer = line.trim(); lines.close(); });
    lines.once('SIGINT', () => { lines.close(); });
    lines.once('close', () => {
      output.write('\n');
      if (answer === undefined) reject(new Error('Cancelled'));
      else resolve(answer);
    });
  });
}
