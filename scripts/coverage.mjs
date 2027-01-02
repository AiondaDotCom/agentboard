// Coverage of the whole application: server, client and the JavaScript of both frontends, from
// the unit tests, the browser and the processes the browser tests start. One way of counting for
// all of them: the one Vitest uses with experimentalAstAwareRemapping. A statement counts at the line
// it begins. Left out are the tools for building, tests, the demo and pictures, shell scripts, HTML
// and CSS, and the code of others under /vendor.
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { transform } from 'esbuild';

// The packages that Vitest itself counts with
const ofVitest = createRequire(createRequire(import.meta.url).resolve('@vitest/coverage-v8'));
const load = async (name) => import(ofVitest.resolve(name));
const { convert } = await load('ast-v8-to-istanbul');
const { mergeScriptCovs } = await load('@bcoe/v8-coverage');
const { default: istanbul } = await load('istanbul-lib-coverage');
const { parseAst } = await import('vite');

const MINIMUM = 80;
const RAW = path.resolve('coverage/all/raw');
const AREAS = [
  ['Server', 'src/**/*.ts'],
  ['Client', 'client/src/**/*.ts'],
  ['Frontend of the board', 'public/*.js'],
  ['Frontend of the client', 'client/public/*.js'],
  ['Runtime collector', 'scripts/runtime-collector.py'],
];

function run(...args) {
  const { status } = spawnSync('npx', args, { stdio: 'inherit', env: { ...process.env, AGENTBOARD_COVERAGE: RAW } });
  // A share from tests that did not all pass proves nothing
  if (status !== 0) throw new Error(`No coverage: "${args.join(' ')}" failed`);
}

const unit = (name) => `coverage/all/${name}`;
if (!process.argv.includes('--only-report')) {
  rmSync('coverage/all', { recursive: true, force: true });
  mkdirSync(RAW, { recursive: true });
  for (const [name, ...config] of [['server'], ['client', '--config', 'client/vitest.config.ts']]) {
    run('vitest', 'run', ...config, '--coverage', '--coverage.experimentalAstAwareRemapping', '--coverage.reporter=json', `--coverage.reportsDirectory=${unit(name)}`,
      // Those of the configurations belong to the other way of counting
      ...['lines', 'statements', 'functions', 'branches'].map((each) => `--coverage.thresholds.${each}=0`));
  }
  run('playwright', 'test', ...process.argv.slice(2));
}

/** Line numbers with the number of runs, in the source and not in the compiled code. */
async function linesOf(file, code, functions) {
  const inline = /\n\/\/# sourceMappingURL=data:application\/json;[^,]*base64,([\w+/=]+)\s*$/.exec(code);
  const sourceMap = inline === null ? undefined : JSON.parse(Buffer.from(inline[1], 'base64').toString('utf8'));
  // Names in the map are relative to different places
  if (sourceMap !== undefined) sourceMap.sources = [path.basename(file)];
  const data = await convert({ ast: parseAst(code), code, ...(sourceMap === undefined ? {} : { sourceMap }), coverage: { url: `file://${path.resolve(file)}`, functions } });
  return Object.values(data).map((each) => istanbul.createFileCoverage(each).getLineCoverage()).reduce((all, each) => Object.assign(all, each), {});
}

const ran = new Map();
const add = (file, lines) => {
  const known = ran.get(file) ?? ran.set(file, new Set()).get(file);
  for (const [line, count] of Object.entries(lines)) if (count > 0) known.add(Number(line));
};

for (const name of ['server', 'client']) {
  for (const [file, data] of Object.entries(JSON.parse(readFileSync(`${unit(name)}/coverage-final.json`, 'utf8')))) add(path.relative('.', file), istanbul.createFileCoverage(data).getLineCoverage());
}

const scripts = new Map();
const recordings = readdirSync(RAW);
for (const kind of ['browser-', 'process-']) if (!recordings.some((name) => name.startsWith(kind))) throw new Error(`No coverage: nothing was recorded for ${kind}*`);
for (const name of recordings) {
  for (const { file, code, functions } of JSON.parse(readFileSync(path.join(RAW, name), 'utf8'))) {
    const key = `${file}\n${code}`;
    const known = scripts.get(key) ?? scripts.set(key, { file, code, all: [] }).get(key);
    known.all.push({ scriptId: '0', url: file, functions });
  }
}
for (const { file, code, all } of scripts.values()) add(file, await linesOf(file, code, mergeScriptCovs(all).functions));

/** What can run comes from the file itself, so a file that no test loads counts the same way. */
async function executable(file) {
  const source = readFileSync(file, 'utf8');
  // Nothing measures Python here: every line with content counts, and none as covered
  if (file.endsWith('.py')) return source.split('\n').flatMap((line, index) => (/^\s*(#|$)/.test(line) ? [] : [index + 1]));
  const { code } = file.endsWith('.ts') ? await transform(source, { loader: 'ts', format: 'esm', target: 'node24', sourcemap: 'inline', sourcefile: file }) : { code: source };
  return Object.keys(await linesOf(file, code, [{ functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }] }])).map(Number);
}

const rows = [];
for (const [area, pattern] of AREAS) {
  for (const file of globSync(pattern).sort()) {
    const lines = await executable(file);
    const hits = ran.get(file) ?? new Set();
    const missed = lines.filter((line) => !hits.has(line));
    rows.push({ area, file, covered: lines.length - missed.length, total: lines.length, missed });
  }
}

const sum = (some) => some.reduce(({ covered, total }, row) => ({ covered: covered + row.covered, total: total + row.total }), { covered: 0, total: 0 });
const show = (name, { covered, total }) => { console.info(`${name.padEnd(44)} ${String(covered).padStart(6)} / ${String(total).padStart(6)}  ${total === 0 ? '     –' : `${String(covered / total * 100)} %`}`); };
for (const { file, ...row } of rows) show(file, row);
console.info('');
for (const [area] of AREAS) show(area, sum(rows.filter((row) => row.area === area)));
const all = sum(rows);
show('Whole application', all);
writeFileSync('coverage/all/summary.json', JSON.stringify({ ...all, files: rows }, null, 1));
if (all.covered * 100 < all.total * MINIMUM) {
  console.error(`Below ${String(MINIMUM)} %`);
  process.exitCode = 1;
}
