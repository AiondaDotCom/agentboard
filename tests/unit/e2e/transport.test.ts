import { describe, expect, it } from 'vitest';
import { E2eError } from '../../../src/e2e/encoding.js';
import { generateKeyPair, keyId } from '../../../src/e2e/keys.js';
import { answerHandshake, startHandshake, type Frame, type HelloAnswer, type Session } from '../../../src/e2e/transport.js';

const server = generateKeyPair();
const pinned = keyId(server.publicKeys);
const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

function connect(): { client: Session; host: Session } {
  const { hello, finish } = startHandshake();
  const { answer, session } = answerHandshake(structuredClone(hello), server);
  return { client: finish(structuredClone(answer), pinned), host: session };
}

describe('opening a connection', () => {
  it('gives both sides the same keys, and every connection others', () => {
    const [one, two] = [connect(), connect()];
    expect(one.host.id).toBe(one.client.id);
    expect(one.host.transcript).toBe(one.client.transcript);
    expect(one.host.open('request', one.client.seal('request', bytes('Hällo'))).content.toString()).toBe('Hällo');
    expect(() => two.host.open('request', one.client.seal('request', bytes('x')))).toThrow(/changed/);
  });

  it('refuses another server, even if it signs correctly', () => {
    const answered = (): { finish: ReturnType<typeof startHandshake>['finish']; answer: HelloAnswer } => {
      const { hello, finish } = startHandshake();
      return { finish, answer: answerHandshake(hello, generateKeyPair()).answer };
    };
    const [one, two] = [answered(), answered()];
    expect(() => one.finish(one.answer, pinned)).toThrow(/not the server/);
    expect(() => two.finish({ ...two.answer, server: server.publicKeys }, pinned)).toThrow(/did not sign/);
  });

  it('notices any change on the way', () => {
    const changes: ((answer: HelloAnswer, other: HelloAnswer) => Partial<HelloAnswer>)[] = [
      (_, { sessionId }): Partial<HelloAnswer> => ({ sessionId }), (_, { random }): Partial<HelloAnswer> => ({ random }), (_, { sent }): Partial<HelloAnswer> => ({ sent }),
      ({ sig }, other): Partial<HelloAnswer> => ({ sig: { ...sig, ed25519: other.sig.ed25519 } }), ({ sig }, other): Partial<HelloAnswer> => ({ sig: { ...sig, mldsa65: other.sig.mldsa65 } }),
    ];
    for (const change of changes) {
      const { hello, finish } = startHandshake();
      const [answer, other] = [answerHandshake(hello, server).answer, answerHandshake(hello, server).answer];
      expect(() => finish({ ...answer, ...change(answer, other) }, pinned)).toThrow(/did not sign/);
    }
    // A proxy that puts in its own keys for the client
    const { hello, finish } = startHandshake();
    const { answer: forOthers } = answerHandshake({ ...hello, keys: startHandshake().hello.keys }, server);
    expect(() => finish(forOthers, pinned)).toThrow(/did not sign/);
  });

  it('can be finished only once, so that keys and numbers never repeat', () => {
    const { hello, finish } = startHandshake();
    const { answer } = answerHandshake(hello, server);
    finish(answer, pinned);
    expect(() => finish(answer, pinned)).toThrow(/already opened/);
    expect(() => startHandshake().finish(null, pinned)).toThrow(E2eError);
  });

  it('refuses malformed requests', () => {
    const { hello } = startHandshake();
    for (const wrong of [undefined, null, {}, { ...hello, v: 2 }]) expect(() => answerHandshake(wrong, server)).toThrow(/version/);
    for (const wrong of [{ ...hello, keys: undefined }, { ...hello, keys: { ...hello.keys, x25519: 'AA==' } }, { ...hello, random: 'AA==' }, { ...hello, random: 1 }]) {
      expect(() => answerHandshake(wrong, server)).toThrow();
    }
    // The right length, but no usable keys
    const [zeros, ones] = [Buffer.alloc(32).toString('base64'), Buffer.alloc(1568, 255).toString('base64')];
    for (const keys of [{ ...hello.keys, x25519: zeros }, { ...hello.keys, mlkem1024: ones }]) expect(() => answerHandshake({ ...hello, keys }, server)).toThrow(/Unusable public keys/);
  });
});

describe('messages', () => {
  it('are accepted once, in any order', () => {
    const { client, host } = connect();
    const [first, second] = [client.seal('request', bytes('1')), client.seal('request', bytes('2'))];
    expect(host.open('request', second).content.toString()).toBe('2');
    expect(host.open('request', first)).toEqual({ n: 1, content: bytes('1') });
    for (const again of [first, second]) expect(() => host.open('request', again)).toThrow(/already arrived/);
  });

  it('are refused when they come far too late', () => {
    const { client, host } = connect();
    const late = client.seal('live', bytes('late'));
    for (let count = 0; count < 1100; count++) host.open('live', client.seal('live', bytes('x')));
    expect(() => host.open('live', late)).toThrow(/already arrived/);
  });

  it('belong to one request, direction and channel', () => {
    const { client, host } = connect();
    const request = host.open('request', client.seal('request', bytes('?')));
    const answer = host.seal('request', bytes('!'), request.n);
    expect(() => client.open('request', answer, 2)).toThrow(/another request/);
    expect(() => client.open('request', { ...answer, re: 2 }, 2)).toThrow(/changed/);
    expect(() => client.open('request', { n: answer.n, ct: answer.ct })).toThrow(/changed/);
    expect(() => client.open('live', answer, request.n)).toThrow(/changed/);
    expect(() => host.open('request', { ...answer, n: 9 }, request.n)).toThrow(/changed/);
    expect(client.open('request', answer, request.n).content.toString()).toBe('!');
  });

  it('keep their number usable when somebody sends a forged one first', () => {
    const { client, host } = connect();
    const real = client.seal('request', bytes('real'));
    expect(() => host.open('request', { ...real, ct: Buffer.alloc(64).toString('base64') })).toThrow(/changed/);
    expect(host.open('request', real).content.toString()).toBe('real');
  });

  it('only show a rough size', () => {
    const { client } = connect();
    const size = (length: number): number => Buffer.from(client.seal('request', Buffer.alloc(length)).ct, 'base64').length - 16;
    expect([0, 1020, 1021, 5000].map(size)).toEqual([1024, 1024, 4096, 16_384]);
    expect(() => client.seal('request', Buffer.alloc(16 * 1024 * 1024))).toThrow(/too large/);
  });

  it('must be well formed', () => {
    const { client, host } = connect();
    const frame = client.seal('request', bytes('x'));
    for (const wrong of [undefined, {}, { ...frame, n: 0 }, { ...frame, n: 1.5 }, { ...frame, n: '1' }]) expect(() => host.open('request', wrong)).toThrow(/Malformed/);
    expect(() => host.open('request', { ...frame, ct: 7 } as unknown as Frame)).toThrow(/Base64/);
  });
});
