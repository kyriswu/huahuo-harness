import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const child = spawn(process.execPath, [resolve(projectRoot, 'node_modules/mastra/dist/index.js'), ...process.argv.slice(2)], {
  cwd: projectRoot,
  env: { ...process.env, HARNESS_PROJECT_ROOT: projectRoot, MASTRA_TELEMETRY_DISABLED: 'true' },
  stdio: 'inherit',
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
child.once('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.once('exit', (code) => { process.exitCode = code ?? 1; });
