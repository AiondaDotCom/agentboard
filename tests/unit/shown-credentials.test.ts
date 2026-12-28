import { expect, it } from 'vitest';
import { ShownCredentials } from '../../src/api/shown-credentials.js';
import { hashSecret } from '../../src/credentials.js';
import { startHandshake } from '../../src/e2e/transport.js';

const START = 1_800_000_000_000;
const MINUTE = 60_000;

it('accepts each proof once, for as long as its time counts', () => {
  let now = START;
  const shown = new ShownCredentials(() => [hashSecret('k')], 100, () => now);
  const hello = (time: number): object => startHandshake('k', time).hello;
  const early = hello(START + 5 * MINUTE);
  expect(shown.of(early)).toBe(hashSecret('k'));
  for (let minute = 0; minute <= 11; minute++) {
    now = START + minute * MINUTE;
    // Others make it forget what is over
    expect(shown.of(hello(now))).toBe(hashSecret('k'));
    expect(shown.of(early)).toBeUndefined();
  }
  // The time is part of the proof
  expect(shown.of({ ...hello(now), time: now + 1 })).toBeUndefined();
  // After a restart it cannot know what it has seen before
  expect(new ShownCredentials(() => [hashSecret('k')], 100, () => now).of(hello(now - 1))).toBeUndefined();
});

it('remembers only so many of one credential', () => {
  let now = START;
  const shown = new ShownCredentials(() => ['a', 'b'].map(hashSecret), 0.3, () => now);
  const accepted = (credential: string): boolean => shown.of(startHandshake(credential, now).hello) !== undefined;
  expect([1, 2, 3, 4].map(() => accepted('a'))).toEqual([true, true, true, false]);
  expect(accepted('b')).toBe(true);
  now += 6 * MINUTE;
  expect(accepted('a')).toBe(true);
});
