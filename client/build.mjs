// Bundles the client with everything it needs into client/dist, so that it
// installs without the server and without further packages.
import { cpSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, 'dist');
const { resolve } = createRequire(import.meta.url);

rmSync(dist, { recursive: true, force: true });
await build({
  entryPoints: [path.join(here, 'src/cli.ts')],
  outfile: path.join(dist, 'cli.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  // Optional native helpers of ws
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  legalComments: 'linked',
  logLevel: 'warning',
});
// Happens if node_modules is a link to another place. The package is public
if (readFileSync(path.join(dist, 'cli.js'), 'utf8').includes(homedir())) throw new Error('The bundle contains paths of this computer. Run npm ci in this directory and build again');
cpSync(path.join(here, '../public'), path.join(dist, 'public'), { recursive: true });
cpSync(path.join(here, 'public'), path.join(dist, 'local'), { recursive: true });
cpSync(path.join(path.dirname(resolve('marked')), 'marked.umd.js'), path.join(dist, 'vendor/marked.js'));
cpSync(path.join(here, '../LICENSE'), path.join(here, 'LICENSE'));
cpSync(resolve('dompurify/dist/purify.min.js'), path.join(dist, 'vendor/dompurify.js'));
