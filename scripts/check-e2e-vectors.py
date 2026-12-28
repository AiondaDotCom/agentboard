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

e = V['envelope']; context = {'v': 1, **V['field'], 'epoch': e['epoch'], 'version': e['version'], 'author': e['author']}
key = hkdf(b64(V['projectKey']), b64(e['salt']), encode('envelope-key', None))
check('envelope: text', AESGCM(key).decrypt(b64(e['nonce']), b64(e['ct']), encode('envelope', context)).decode() == V['text'])
ed(V['agent']['publicKeys'], e['sig'], 'envelope', {**context, 'salt': e['salt'], 'nonce': e['nonce'], 'ct': e['ct']}); check('envelope: signature', True)
check('envelope: hash', digest('envelope-hash', e) == V['envelopeHash'])
check('wrapped key: hash', digest('wrapped-key-hash', V['wrapped']) == V['wrappedHash'])
unsigned = without(V['list'], 'sig')
ed(V['owner']['publicKeys'], V['list']['sig'], 'member-list', unsigned); check('member list: signature', True)
check('member list: hash', digest('member-list-hash', {'list': unsigned, 'sig': V['list']['sig']}) == V['listHash'])
check('member list: names the wrapped key', V['list']['keys'] == {'1/' + V['agentId']: V['wrappedHash']})
o = V['plain']['opening']
check('readable value', digest('plain-value', {**V['plain']['context'], 'salt': b64(o['salt']), 'value': o['value']}) == V['plain']['commitment'])
entry = without(V['entry'], 'sig'); entry['changes'] = [{'refers': None, 'parentId': None, **c} for c in entry['changes']]
ed(V['agent']['publicKeys'], V['entry']['sig'], 'chain-entry', entry); check('chain entry: signature', True)
check('chain entry: hash', digest('chain-entry-hash', {'entry': entry, 'sig': V['entry']['sig']}) == V['entryHash'])
o = V['ownerChange']; statement = {'owner': o['afterId'], 'former': [o['beforeId']]}
check('owner change: key ids', [digest('key-id', o[name]) for name in ('before', 'after')] == [o['beforeId'], o['afterId']])
ed(o['after'], o['line']['sig'], 'owner-line', statement); check('owner line: signature of the new key', o['line']['former'] == [o['before']])
ed(o['before'], o['approval'], 'owner-change', statement); check('owner change: approval of the old key', True)
unsigned = without(o['list'], 'sig')
ed(o['after'], o['list']['sig'], 'member-list', unsigned); check('member list with a computer: signature', unsigned['members'][0]['computer'] is True)
check('member list with a computer: hash', digest('member-list-hash', {'list': unsigned, 'sig': o['list']['sig']}) == o['listHash'])
check('member list: all project keys for the new owner', sorted(o['list']['keys']) == [f"{epoch}/{o['afterId']}" for epoch in (1, 2)])
entry = without(o['entry'], 'sig'); entry['changes'] = [{'refers': None, 'parentId': None, 'sealed': {}, 'plain': {}, **c} for c in entry['changes']]
ed(o['after'], o['entry']['sig'], 'chain-entry', entry); check('owner change: signature of the entry', True)
check('owner change: hash of the entry', digest('chain-entry-hash', {'entry': entry, 'sig': o['entry']['sig']}) == o['entryHash'])
entry = without(V['deleteSource'], 'sig'); entry['changes'] = [{'refers': None, 'parentId': None, 'sealed': {}, 'plain': {}, **c} for c in entry['changes']]
ed(V['owner']['publicKeys'], V['deleteSource']['sig'], 'chain-entry', entry); check('deleting the readable project: signature', True)
check('deleting the readable project: hash', digest('chain-entry-hash', {'entry': entry, 'sig': V['deleteSource']['sig']}) == V['deleteSourceHash'])
def signed_change(c):
    c = {'refers': None, 'parentId': None, 'sealed': {}, 'plain': {}, **c}
    if 'closing' in c:
        closing = c['closing']
        c['closing'] = {**closing, 'lost': [{'file': None, **part} for part in closing['lost']], 'purges': [{'entry': signed_entry(order), 'sig': order['sig']} for order in closing['purges']]}
    return c
def signed_entry(e): return {**without(e, 'sig'), 'changes': [signed_change(c) for c in e['changes']]}
O = V['ownerChangeLost']; entry = signed_entry(O['entry'])
ed(O['after'], O['entry']['sig'], 'chain-entry', entry); check('owner change with a lost project key: signature', entry['changes'][0]['epochs'] == [1])
check('owner change with a lost project key: hash', digest('chain-entry-hash', {'entry': entry, 'sig': O['entry']['sig']}) == O['hash'])
R = V['restored']
for name in ('closing', 'withEpochs', 'purged'):
    given = R[name]['entry']; entry = signed_entry(given)
    ed(V['owner']['publicKeys'], given['sig'], 'chain-entry', entry); check(f'closing entry ({name}): signature', ('epochs' in given['changes'][0]['closing']) == (name == 'withEpochs'))
    check(f'closing entry ({name}): hash', digest('chain-entry-hash', {'entry': entry, 'sig': given['sig']}) == R[name]['hash'])
    for order in given['changes'][0]['closing']['purges']: ed(V['owner']['publicKeys'], order['sig'], 'chain-entry', signed_entry(order)); check(f'closing entry ({name}): deletion inside', True)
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
