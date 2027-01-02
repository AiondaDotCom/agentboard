// Loaded into every process that the browser tests start (see tests/e2e/test.ts). Like
// NODE_V8_COVERAGE, but it also keeps the code that really ran: tsx compiles it in memory.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = pathToFileURL(path.resolve(import.meta.dirname, '..')).href;
const own = (url) => url.startsWith(`${root}/src/`) || url.startsWith(`${root}/client/src/`);
const session = new Session();
session.connect();

// These calls answer at once, so they also work while the process exits
function call(method, parameters) {
  let answer;
  session.post(method, parameters, (error, result) => {
    if (error) throw new Error(`${method}: ${error.message}`);
    answer = result;
  });
  return answer;
}

call('Profiler.enable');
call('Profiler.startPreciseCoverage', { callCount: true, detailed: true });

process.on('exit', () => {
  const scripts = call('Profiler.takePreciseCoverage').result.filter(({ url }) => own(url));
  call('Debugger.enable');
  const entries = scripts.map(({ scriptId, url, functions }) => ({
    file: path.relative(path.resolve(import.meta.dirname, '..'), new URL(url).pathname),
    code: call('Debugger.getScriptSource', { scriptId }).scriptSource, functions,
  }));
  writeFileSync(path.join(process.env.AGENTBOARD_COVERAGE, `process-${randomUUID()}.json`), JSON.stringify(entries));
});
// The tests end servers and clients with this signal, which would skip "exit"
process.once('SIGTERM', () => { process.exit(143); });
