import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PRIORITIES, WORK_TYPES } from '../../src/types.js';

const root = path.resolve(import.meta.dirname, '../..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

const BOARD = ['en', 'de'];
const ALL = [...BOARD, 'fr', 'es', 'pt', 'pt-BR'];

interface I18n { t(key: string, values?: Record<string, string>): string; setLanguage(language: string): void; readonly language: string }

/** Loads the files as a browser would. `kept` is its storage and survives, `isDoor` is the page of the owner's keys. */
function load(languages: string[], kept: Record<string, string> = {}, isDoor = true): I18n {
  const localStorage = { getItem: (name: string): string | null => kept[name] ?? null, setItem: (name: string, value: string): void => { kept[name] = value; } };
  const window: { i18n?: I18n; dispatchEvent: () => void } = { dispatchEvent: (): void => undefined };
  const document = { documentElement: { dataset: {} }, addEventListener: (): void => undefined, querySelectorAll: (): never[] => [] };
  const context = vm.createContext({ window, document, localStorage, navigator: { languages, language: languages[0] }, Event });
  vm.runInContext(read('public/i18n.js'), context);
  if (isDoor) vm.runInContext(read('client/public/door-i18n.js'), context);
  return window.i18n as I18n;
}

/** Texts in the code: they begin with a capital letter and have more than one word. */
function textsIn(code: string): string[] {
  const literals = [...code.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)];
  return literals.map((found) => (found[1] ?? found[2] ?? '').replace(/\\(.)/g, '$1')).filter((text) => /^[A-Z]\S* .*[a-z]/.test(text));
}

/** What the local client hands on from these files, by file. Texts with a value are in WITH_VALUES of door.js. */
const TRACED: Record<string, string[]> = {
  'client/src/ui.ts': ['Open the address that "agentboard-client ui" shows', 'It was locked in the meantime. Unlock again'],
  'client/src/connection.ts': ['The server cannot be reached. Check your connection and try again', 'The server did not answer in time', 'The answer of the server did not arrive completely'],
  'client/src/owner-projects.ts': ['Unreadable project', 'Removed for good'],
  'src/e2e/encoding.ts': ['Text is not valid Unicode', 'Expected Base64 text', 'Invalid Base64', 'Unexpected length'],
  'src/e2e/keys.ts': ['Public keys are missing'],
  'src/e2e/cipher.ts': ['Content was changed or the key does not match', 'Ciphertext is too short'],
  'src/e2e/owner-change.ts': ['Malformed list of former owner keys', 'An owner key is listed twice', 'The former owner keys are not signed by the owner'],
  'src/e2e/transport.ts': ['This is not the server this client was set up with', 'The server did not sign this connection', 'Malformed message', 'This message answers another request', 'This message has already arrived', 'Message is too large'],
  'src/services/e2e-projects.ts': [
    'Malformed encrypted data', 'This server already has an owner with another key', 'The owner key in the backup is not one of the earlier keys of this owner',
    'The change is not signed by the owner key in the backup', 'Encrypted projects are not set up on this server yet',
    'The server was restored from a backup. The owner opens the local board and confirms the keys with the admin key first',
  ],
  'src/services/owner-keys.ts': ['The former owner keys are not the ones this server knows', 'The protected keys are not signed by the new owner key', 'The change is not signed by the current owner'],
  'src/services/owner-vault.ts': ['The protected keys are not signed by the owner', 'The protected keys were changed in the meantime'],
  'src/api/middleware/auth.ts': ['Only a signed-in person can do this', 'Missing X-Admin-Key header', 'Invalid admin key'],
  'src/api/transport.ts': ['The request failed', 'Malformed request', 'The answer is too large', 'Unauthorized: these credentials are not valid'],
};
/** Texts of owner.ts that only the terminal shows, or that are part of a longer one. */
const NOT_ON_THE_PAGE = [/^This computer is not set up yet/, /^The board is for the owner/, /^This computer is already set up for an agent/, /^The server did not accept the admin key/, /Confirm that first$/];

function keysOfThePage(): string[] {
  const inPage = [...read('client/public/door.html').matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map(([, key]) => key as string);
  const inOwner = textsIn(read('client/src/owner.ts')).filter((text) => !NOT_ON_THE_PAGE.some((pattern) => pattern.test(text)));
  // Everything the core refuses, with the lengths as they are shown
  const inVault = [...read('src/e2e/vault.ts').matchAll(/new E2eError\((['"`])(.*?)\1\)/g)].map(([, , text]) => (text as string).replace('${PHRASE_WORDS}', '24').replace('${PASSWORD_LENGTH}', '16'));
  const withLock = 'The server has forgotten the other owner keys. If the keys of this computer go on now, these projects stay unreadable until both are joined. Confirm that first. Lock this computer and unlock it again';
  return [...new Set([
    ...inPage, ...textsIn(read('client/public/door.js')), 'no reason, status {status}', ...inOwner, withLock,
    ...inVault.filter((text) => !text.includes('${')), ...Object.values(TRACED).flat(),
  ])];
}

const placeholders = (text: string): string[] => [...text.matchAll(/\{\w+\}/g)].map(([found]) => found).sort();

describe('the page of the owner keys', () => {
  it('has every text in every language, with the same values', () => {
    const keys = keysOfThePage();
    expect(keys.length).toBeGreaterThan(130);
    const problems: string[] = [];
    for (const language of ALL.slice(1)) {
      const { t } = load([language]);
      for (const key of keys) {
        const text = t(key);
        // Some words are the same in both
        if (text === key && !['Server', 'Date', 'Code', '2. Passkey'].includes(key)) problems.push(`${language}: missing: ${key}`);
        if (String(placeholders(text)) !== String(placeholders(key))) problems.push(`${language}: other values: ${key}`);
        for (const [command] of key.matchAll(/npm run keys -- [a-z-]+( admin)?/g)) if (!text.includes(command)) problems.push(`${language}: without ${command}: ${key}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('has no translation nobody uses', () => {
    const keys = new Set(keysOfThePage());
    const unused = [...read('client/public/door-i18n.js').matchAll(/^ {4}'((?:[^'\\]|\\.)+)': \[/gm)].map(([, key]) => (key as string).replace(/\\(.)/g, '$1')).filter((key) => !keys.has(key));
    expect(unused).toEqual([]);
  });

  it('knows only messages that still exist', () => {
    for (const [file, texts] of Object.entries(TRACED)) for (const text of texts) expect(read(file), file).toContain(text);
    for (const [file, text] of [['src/e2e/vault.ts', 'Word ${unknown + 1} of the recovery phrase is misspelled'], ['client/src/connection.ts', 'No encrypted connection to the server (status ${String(status)}). Something in between may be blocking it, or the server is busy'], ['client/src/api.ts', 'no reason, status ${String(status)}'], ['client/src/owner.ts', '${WITHOUT}. Lock this computer and unlock it again']] as const) expect(read(file)).toContain(text);
  });

  it('offers every language under its own name', () => {
    const options = [...read('client/public/door.html').matchAll(/<option value="([^"]+)">([^<]+)</g)].map(([, value, name]) => [value, name]);
    expect(options).toEqual([['en', 'English'], ['de', 'Deutsch'], ['fr', 'Français'], ['es', 'Español'], ['pt', 'Português'], ['pt-BR', 'Português (Brasil)']]);
  });
});

describe('the language', () => {
  it.each([
    [['pt-BR', 'pt', 'en'], 'pt-BR'], [['pt-br'], 'pt-BR'], [['pt-PT'], 'pt'], [['pt-AO', 'pt-BR'], 'pt'], [['fr-CA', 'en'], 'fr'], [['es-419'], 'es'], [['de-AT'], 'de'],
    [['it', 'nl-BE', 'es-MX', 'en'], 'es'], [['en-GB', 'fr'], 'en'], [['it', 'ja'], 'en'], [[], 'en'],
  ])('of %j is %s', (languages, expected) => { expect(load(languages).language).toBe(expected); });

  it('stays English or German on the board, whatever is chosen on the page of the keys', () => {
    const kept: Record<string, string> = {};
    load(['es', 'de'], kept).setLanguage('fr');
    expect(load(['es', 'de'], kept).language).toBe('fr');
    const board = load(['es', 'de'], kept, false);
    expect(board.language).toBe('de');
    board.setLanguage('fr');
    expect(board.language).toBe('de');
    // A choice there does not undo the one here
    board.setLanguage('en');
    expect(load(['es', 'de'], kept, false).language).toBe('en');
    expect(load(['es', 'de'], kept).language).toBe('fr');
  });

  it('follows a choice of English or German everywhere', () => {
    const kept: Record<string, string> = {};
    load(['fr'], kept).setLanguage('de');
    expect([load(['fr'], kept).language, load(['fr'], kept, false).language]).toEqual(['de', 'de']);
    // Chosen on the board, where French was not to be had
    expect(load(['en'], { 'agentboard.language': 'de' }).language).toBe('de');
    expect(load(['fr'], { 'agentboard.language': 'de' }).language).toBe('fr');
  });

  it('ignores what is not a language', () => {
    expect(load(['fr'], { 'agentboard.language': 'constructor', 'agentboard.language.more': 'toString' }).language).toBe('fr');
  });
});

describe('texts of the local client on the board', () => {
  const german = load(['de'], {}, false);
  german.setLanguage('de');
  const missing = (texts: readonly string[]): string[] => [...new Set(texts)].filter((text) => german.t(text) === text);
  const unquoted = (text: string): string => text.replace(/\\(.)/g, '$1');

  it('of the entries that do not count are translated, with every reason', () => {
    const page = read('client/public/uncounted.js');
    const texts = textsIn(page).concat([...page.matchAll(/\bt\('((?:[^'\\]|\\.)+)'/g)].map(([, text]) => text as string), [...page.matchAll(/\/, '([^']+)'\]/g)].map(([, text]) => text as string));
    expect(texts.length).toBeGreaterThan(8);
    expect(missing(texts)).toEqual([]);
    const reasons = ['board', 'history', 'attachments', 'payload'].flatMap((name) => [...read(`src/e2e/${name}.ts`).matchAll(/(?:\brule\(.*|new BoardRuleError\(|new E2eError\(|: )'((?:[A-Z]|")(?:[^'\\\n]|\\.)* (?:[^'\\\n]|\\.)*)'\)/g)].map(([, text]) => unquoted(text as string)));
    expect(reasons.length).toBeGreaterThan(45);
    // An entry of the owner that ends a loss is explained at the top of the page
    expect(missing(reasons)).toEqual([]);
    expect(missing(['"priority" must be one of low, medium, high, critical', '"work_type" must be one of mechanical, judgment'])).toEqual([]);
    expect([PRIORITIES.join(', '), WORK_TYPES.join(', ')]).toEqual(['low, medium, high, critical', 'mechanical, judgment']);
  });

  it('of the takeover are translated', () => {
    const texts = ['take-over', 'take-over-plan', 'take-over-rest'].flatMap((name) => {
      const code = read(`client/src/${name}.ts`);
      return [...code.matchAll(/\b(?:message|add)\((?:[^'()]*\? )?'((?:[^'\\\n]|\\.)+)'/g), ...code.matchAll(/name: '((?:[^'\\\n]|\\.)+)', label: true/g)].map(([, text]) => unquoted(text as string));
    });
    expect(texts.length).toBeGreaterThan(60);
    expect(missing(texts)).toEqual([]);
  });
});
