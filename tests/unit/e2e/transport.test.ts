import { describe, expect, it } from 'vitest';
import { E2eError } from '../../../src/e2e/encoding.js';
import { generateKeyPair, keyId } from '../../../src/e2e/keys.js';
import { answerHandshake, decodeFrame, encodeFrame, FORMATS, startHandshake, type HelloAnswer, type Session } from '../../../src/e2e/transport.js';

const server = generateKeyPair();
const pinned = keyId(server.publicKeys);
const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

function connect(): { client: Session; host: Session } {
  const { hello, finish } = startHandshake();
  const { answer, session } = answerHandshake(structuredClone(hello), server);
  return { client: finish(structuredClone(answer), pinned), host: session as Session };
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
      (_, { sessionId }): Partial<HelloAnswer> => ({ sessionId }), (_, { random }): Partial<HelloAnswer> => ({ random }), (_, { sent }): Partial<HelloAnswer> => ({ sent }), (): Partial<HelloAnswer> => ({ formats: [2, 3] }),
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
    for (const wrong of [undefined, null, {}, { ...hello, v: '2' }]) expect(() => answerHandshake(wrong, server)).toThrow(/version/);
    for (const formats of [null, [], 'x', [1.5], ['2'], Array.from({ length: 101 }, () => 2)]) expect(() => answerHandshake({ ...hello, formats }, server)).toThrow(/list of formats/);
    for (const wrong of [{ ...hello, keys: undefined }, { ...hello, keys: { ...hello.keys, x25519: 'AA==' } }, { ...hello, random: 'AA==' }, { ...hello, random: 1 }]) {
      expect(() => answerHandshake(wrong, server)).toThrow();
    }
    // The right length, but no usable keys
    const [zeros, ones] = [Buffer.alloc(32).toString('base64'), Buffer.alloc(1568, 255).toString('base64')];
    for (const keys of [{ ...hello.keys, x25519: zeros }, { ...hello.keys, mlkem1024: ones }]) expect(() => answerHandshake({ ...hello, keys }, server)).toThrow(/Unusable public keys/);
  });
});

describe('formats of encrypted projects', () => {
  const finished = (client: number[], host: number[]): () => Session => {
    const { hello, finish } = startHandshake(undefined, undefined, client);
    const { answer, session } = answerHandshake(hello, server, host);
    expect(session === undefined).toBe(!client.some((format) => host.includes(format)));
    return () => finish(answer, pinned);
  };

  it('are named by both sides, and one in common is enough', () => {
    expect(FORMATS).toEqual([2]);
    expect(finished([2], [2, 3])()).toBeDefined();
    expect(finished([2, 3], [2])()).toBeDefined();
  });

  it('say who has to be updated, signed by the server', () => {
    expect(finished([2], [3, 4])).toThrow(expect.objectContaining({ code: 'client_outdated' }) as Error);
    expect(finished([3], [2])).toThrow(expect.objectContaining({ code: 'server_outdated' }) as Error);
    // Nobody on the way can claim it
    const { hello, finish } = startHandshake();
    expect(() => finish({ ...answerHandshake(hello, server).answer, formats: [9] }, pinned)).toThrow(/did not sign/);
    const { hello: other, finish: finishOther } = startHandshake();
    expect(() => finishOther({ ...answerHandshake(other, server).answer, formats: 'x' }, pinned)).toThrow(/list of formats/);
  });

  it('tell clients of the first version to update', () => {
    const { formats, ...rest } = startHandshake().hello;
    expect(formats).toEqual([2]);
    for (const old of [{ ...rest, v: 1 }, rest]) expect(() => answerHandshake(old, server)).toThrow(expect.objectContaining({ code: 'client_outdated', message: expect.stringMatching(/Update agentboard-client/) as string }) as Error);
    expect(() => answerHandshake({ ...rest, v: 3 }, server)).toThrow(expect.objectContaining({ code: 'server_outdated' }) as Error);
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
    expect(() => host.open('request', { ...real, ct: Buffer.alloc(64) })).toThrow(/changed/);
    expect(host.open('request', real).content.toString()).toBe('real');
  });

  it('only show a rough size', () => {
    const { client } = connect();
    const size = (length: number): number => client.seal('request', Buffer.alloc(length)).ct.length - 16;
    expect([0, 1020, 1021, 5000].map(size)).toEqual([1024, 1024, 4096, 16_384]);
    expect(() => client.seal('request', Buffer.alloc(16 * 1024 * 1024))).toThrow(/too large/);
  });

  it('must be well formed', () => {
    const { client, host } = connect();
    const frame = client.seal('request', bytes('x'));
    for (const n of [0, 1.5, 2 ** 60]) expect(() => host.open('request', { ...frame, n })).toThrow(/Malformed/);
    for (const wrong of [undefined, {}, 'x', Buffer.alloc(15)]) expect(() => decodeFrame(wrong)).toThrow(/Malformed/);
    expect(() => host.open('request', decodeFrame(Buffer.alloc(16)))).toThrow(/Malformed/);
    expect(() => host.open('request', { ...frame, ct: Buffer.alloc(3) })).toThrow(/too short/);
  });

  it('travel as bytes, with their numbers in front', () => {
    const ct = Buffer.from('content');
    for (const frame of [{ n: 1, ct }, { n: 2 ** 40, re: 7, ct }]) expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
    expect(encodeFrame({ n: 1, ct })).toHaveLength(16 + ct.length);
  });
});
