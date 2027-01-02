import { createInterface } from 'node:readline';
import { Writable, type Readable } from 'node:stream';

/**
 * One line of a pipe. What comes after it stays there for the next question. Nothing if
 * the pipe has ended.
 */
export function readLine(input: Readable): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    let text = Buffer.alloc(0);
    const finish = (line?: Buffer): void => {
      input.off('readable', read).off('end', end).off('error', reject);
      // Otherwise an open pipe would keep the program running. Node counts the pipe as paused
      // while somebody listens for "readable", so it has to be started once before
      setImmediate(() => {
        input.resume();
        input.pause();
        resolve(line?.toString('utf8').trim());
      });
    };
    const end = (): void => { finish(text.length === 0 ? undefined : text); };
    const read = (): void => {
      for (let chunk = input.read() as Buffer | null; chunk !== null; chunk = input.read() as Buffer | null) {
        text = Buffer.concat([text, chunk]);
        const length = text.indexOf('\n');
        if (length === -1) continue;
        if (length + 1 < text.length) input.unshift(text.subarray(length + 1));
        finish(text.subarray(0, length));
        return;
      }
    };
    if (input.readableEnded) finish();
    else input.on('readable', read).on('end', end).on('error', reject);
  });
}

/** For values a script may give. Decisions that only a person can make do not use it. */
export async function askPipe(question: string, input: Readable, output: Writable): Promise<string> {
  output.write(question);
  const line = await readLine(input);
  output.write('\n');
  if (line === undefined) throw new Error('Cancelled');
  return line;
}

/** With TERM=dumb, Node leaves the backspace key in the line instead of carrying it out. */
function corrected(line: string): string {
  const typed: string[] = [];
  for (const character of line) {
    if (character === '\u007f' || character === '\b') typed.pop();
    else typed.push(character);
  }
  return typed.join('');
}

/** Asks without showing what is typed: it would stay in the window of the terminal and in its scrollback. */
export async function askHidden(question: string, input: Readable & { isTTY?: boolean }, output: Writable): Promise<string> {
  if (input.isTTY !== true) return askPipe(question, input, output);
  return new Promise((resolve, reject) => {
    output.write(question);
    // Takes over the echo of the terminal and shows none of it
    const nowhere = new Writable({ write: (_chunk, _encoding, done): void => { done(); } });
    const lines = createInterface({ input, output: nowhere, terminal: true });
    let answer: string | undefined;
    lines.once('line', (line) => { answer = corrected(line).trim(); lines.close(); });
    lines.once('SIGINT', () => { lines.close(); });
    lines.once('close', () => {
      output.write('\n');
      if (answer === undefined) reject(new Error('Cancelled'));
      else resolve(answer);
    });
  });
}
