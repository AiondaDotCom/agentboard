"""Checks tests/fixtures/e2e-vectors.json without any code of Agentboard.

Needs the package `cryptography` (44 or later) with OpenSSL 3.2 or later for Argon2id,
and the list of words from node_modules/@scure/bip39, whose hash is checked. ML-KEM and ML-DSA are checked against OpenSSL in
tests/unit/e2e/core.test.ts. Pass the ML-KEM shared secret (hex) as an argument to
also check how both secrets are combined.
"""
import base64, hashlib, hmac, json, re, struct, sys, pathlib, unicodedata
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey, Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives import hashes, serialization

V = json.loads((pathlib.Path(__file__).parent.parent / 'tests/fixtures/e2e-vectors.json').read_text())
b64 = base64.b64decode

def text(s):
    raw = s.encode('utf-8'); return b'\x04' + struct.pack('>I', len(raw)) + raw
def enc(v):
    if v is None: return b'\x00'
    if v is False: return b'\x01'
    if v is True: return b'\x02'
    if isinstance(v, int): return b'\x03' + struct.pack('>Q', v)
    if isinstance(v, str): return text(v)
    if isinstance(v, bytes): return b'\x05' + struct.pack('>I', len(v)) + v
    if isinstance(v, list): return b'\x06' + struct.pack('>I', len(v)) + b''.join(map(enc, v))
    keys = sorted(v, key=lambda k: k.encode('utf-16-be'))
    return b'\x07' + struct.pack('>I', len(v)) + b''.join(text(k) + enc(v[k]) for k in keys)
def encode(purpose, v): return text('agentboard/v1/' + purpose) + enc(v)
def digest(purpose, v): return hashlib.sha256(encode(purpose, v)).hexdigest()
def hkdf(key, salt, info): return HKDF(hashes.SHA256(), 32, salt, info).derive(key)
def ed(keys, sig, purpose, v): Ed25519PublicKey.from_public_bytes(b64(keys['ed25519'])).verify(b64(sig['ed25519']), encode(purpose, v))
def without(d, *names): return {k: v for k, v in d.items() if k not in names}
def check(name, ok):
    print(('ok   ' if ok else 'FAIL ') + name)
    if not ok: sys.exit(1)

raw = lambda key: key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
check('encoding', encode('test', V['encoding']['value']).hex() == V['encoding']['hex'])
for who in ('owner', 'agent'):
    pub, sec = V[who]['publicKeys'], V[who]['secretKeys']
    check(f'{who}: key id', digest('key-id', pub) == V[who + 'Id'])
    check(f'{who}: public keys', raw(Ed25519PrivateKey.from_private_bytes(b64(sec['ed25519']))) == b64(pub['ed25519']) and raw(X25519PrivateKey.from_private_bytes(b64(sec['x25519']))) == b64(pub['x25519']))

check('wrapped key: hash', digest('wrapped-key-hash', V['wrapped']) == V['wrappedHash'])
o = V['ownerChange']; statement = {'owner': o['afterId'], 'former': [o['beforeId']]}
check('owner change: key ids', [digest('key-id', o[name]) for name in ('before', 'after')] == [o['beforeId'], o['afterId']])
ed(o['after'], o['line']['sig'], 'owner-line', statement); check('owner line: signature of the new key', o['line']['former'] == [o['before']])
ed(o['before'], o['approval'], 'owner-change', statement); check('owner change: approval of the old key', True)

# A whole project of format 2, from the stored blocks to the changes in them
P = V['project']; block_length = 8192; people = {}; head = (0, ''); wrapped = {f"{w['epoch']}/{w['recipient']}": digest('wrapped-key-hash', w) for w in P['wrappedKeys']}
owners = {digest('key-id', keys): keys for keys in P['line']}; seen = set(); removed = set()
def signed_by(keys, given, purpose): ed(keys, given['sig'], purpose, without(given, 'sig'))
def open_block(entry, index, data):
    ref = entry['blocks'][index]; raw = b64(data)
    assert len(raw) == 12 + block_length + 16 and digest('block-hash', raw) == ref['hash']
    context = {'format': 2, 'projectId': P['id'], 'epoch': entry['epoch'], 'id': ref['id']}
    plain = AESGCM(hkdf(b64(P['keys'][entry['epoch'] - 1]), bytes.fromhex(ref['id']), encode('block-key', None))).decrypt(raw[:12], raw[12:], encode('block', context))
    length = struct.unpack('>I', plain[:4])[0]
    assert not any(plain[4 + length:])
    return plain[4:4 + length]
for stored in P['entries']:
    entry, blocks = stored['entry'], stored['blocks']; name = f"entry {entry['seq']}"; admin = entry.get('admin', {})
    assert (entry['format'], entry['projectId'], entry['seq'], entry['prev']) == (2, P['id'], head[0] + 1, head[1]), name
    if 'access' in admin:
        people.update({digest('key-id', member['keys']): member['keys'] for member in admin['access']['members']})
        assert all(wrapped[place] == given for place, given in admin['access']['keys'].items()), name
    signed_by({**people, **owners}[entry['author']], entry, 'entry')
    if 'card' in admin: assert admin['card']['format'] == 2; signed_by(owners[admin['card']['owner']], admin['card'], 'project-card')
    head = (entry['seq'], digest('entry-hash', {'entry': without(entry, 'sig'), 'sig': entry['sig']}))
    ids = [ref['id'] for ref in entry['blocks']]
    assert len(ids) in (0, 2, 4, 8, 16, 32, 64, 128) and not seen & set(ids), name
    seen |= set(ids); removed |= set(admin.get('remove', {}).get('blocks', []))
    contents = [None if data is None else open_block(entry, index, data) for index, data in enumerate(blocks)]
    if contents:
        size = struct.unpack('>H', contents[0][:2])[0]
        changes = json.loads(b''.join(contents[:size])[2:])['changes']; used = set(range(size)); result = []
        for change in changes:
            back = {'head': without(change, 'content', 'file')}
            for part in ('content', 'file'):
                if part not in change: continue
                place = change[part]; assert not used & set(place['blocks']), name
                used |= set(place['blocks']); pieces = [contents[index] for index in place['blocks']]
                if None in pieces: back[part] = None; continue
                data = b''.join(pieces); assert len(data) == place['length'], name
                back[part] = json.loads(data) if part == 'content' else base64.b64encode(data).decode()
            result.append(back)
        # Null where the blocks were removed for good
        expected = [{**change, **{part: None for part in ('content', 'file') if part in change and got[part] is None}} for change, got in zip(stored['changes'], result)]
        assert result == expected, name
        assert all(contents[index] == b'' for index in range(len(contents)) if index not in used), name
    check(f'{name}: signature, blocks and content', True)
check('project: end of the chain', head == (P['head']['seq'], P['head']['hash']))
gone = {ref['id'] for stored in P['entries'] for ref, data in zip(stored['entry']['blocks'], stored['blocks']) if data is None}
check('project: exactly the listed blocks are removed', removed == gone and len(gone) == 1)
R = V['statements']
for name, who, purpose in (('unblock', 'owner', 'agent-unblock'), ('restart', 'agent', 'access-restart'), ('directory', 'owner', 'project-directory')):
    ed(V[who]['publicKeys'], R[name]['signature'], purpose, R[name]['value']); check(f'{purpose}: signature', True)
p = V['pairing']
check('pairing: commitment', digest('pairing-commitment', {'pairingId': p['id'], 'agent': V['agentId'], 'nonce': b64(p['agentNonce'])}) == p['commitment'])
check('pairing: proof', hmac.new(b64(p['secret']), encode('pairing-proof', {'pairingId': p['id'], 'agent': V['agentId'], 'commitment': p['commitment']}), 'sha256').hexdigest() == p['proof'])
number = hashlib.sha256(encode('pairing-number', {'pairingId': p['id'], 'agent': V['agentId'], 'owner': V['ownerId'], 'agentNonce': b64(p['agentNonce']), 'ownerNonce': b64(p['ownerNonce'])})).digest()
check('pairing: number', f"{int.from_bytes(number[:6], 'big') % 1000000:06d}" == p['number'])

def times(a, b):  # GF(256), carry-less product, then reduced
    product = 0
    for i in range(8):
        if b >> i & 1: product ^= a << i
    for i in range(14, 7, -1):
        if product >> i & 1: product ^= 0x11b << (i - 8)
    return product
def divide(a, b): return next(q for q in range(256) if times(q, b) == a)
def line(at, points):
    (p, u), (q, v) = points
    return bytes(times(x, divide(at ^ q, p ^ q)) ^ times(y, divide(at ^ p, p ^ q)) for x, y in zip(u, v))
def unmask(factor, secret, part): return bytes(x ^ y for x, y in zip(b64(part['share']), hkdf(secret, b64(part['salt']), encode('vault-share/' + factor, None))))

words = re.search('`([^`]+)`', (pathlib.Path(__file__).parent.parent / 'node_modules/@scure/bip39/wordlists/english.js').read_text()).group(1).split('\n')
check('vault: list of words', hashlib.sha256(('\n'.join(words) + '\n').encode()).hexdigest() == '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda')
for name in ('vault', 'vaultAfterRestore'):
    O = V[name]; vault, factors = O['vault'], O['factors']; pw = vault['password']
    check(name + ': readable ids of the keys', 'owners' not in vault or vault['owners'] == O['keyIds'])
    bits = 0
    for word in factors['phrase'].split(' '): bits = bits << 11 | words.index(word)
    entropy = (bits >> 8).to_bytes(32, 'big')
    check(name + ': checksum of the phrase', hashlib.sha256(entropy).digest()[0] == bits & 255)
    stretched = Argon2id(salt=b64(pw['salt']), length=32, iterations=pw['passes'], lanes=pw['lanes'], memory_cost=pw['memory']).derive(unicodedata.normalize('NFKC', factors['password']).encode())
    shares = [(1, unmask('password', stretched, pw)), *((2, unmask('passkey', b64(f['prf']), p)) for f, p in zip(factors['passkeys'], vault['passkeys'])), (3, unmask('phrase', entropy, vault['phrase']))]
    check(name + ': password share', shares[0][1] == b64(O['share']))
    pairs = [(a, b) for a in shares for b in shares if a[0] < b[0]]
    masters = {line(0, pair) for pair in pairs}
    check(name + ': any two shares give the same master key', len(pairs) == 5 and len(masters) == 1)
    aad = encode('vault-keys', {**without(vault, 'keys'), 'salt': vault['keys']['salt']})
    seeds = AESGCM(hkdf(masters.pop(), b64(vault['keys']['salt']), encode('vault-keys', None))).decrypt(b64(vault['keys']['nonce']), b64(vault['keys']['sealed']), aad)
    check(name + ': owner keys', seeds == b''.join(b64(k[name]) for k in O['secretKeys'] for name in ('x25519', 'mlkem1024', 'ed25519', 'mldsa65')))

if len(sys.argv) > 1:
    w = V['wrapped']; pub = V['agent']['publicKeys']
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PublicKey
    classic = X25519PrivateKey.from_private_bytes(b64(V['agent']['secretKeys']['x25519'])).exchange(X25519PublicKey.from_public_bytes(b64(w['kem']['x25519'])))
    transcript = hashlib.sha256(b''.join(map(b64, (w['kem']['x25519'], w['kem']['mlkem1024'], pub['x25519'], pub['mlkem1024'])))).digest()
    kek = hkdf(classic + bytes.fromhex(sys.argv[1]), b'\0' * 32, b'agentboard-kem-v1' + transcript)
    aad = encode('project-key', {'projectId': w['projectId'], 'epoch': w['epoch'], 'recipient': w['recipient']})
    check('wrapped key: opens', AESGCM(kek).decrypt(b64(w['nonce']), b64(w['ct']), aad) == b64(V['projectKey']))
