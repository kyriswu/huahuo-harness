import { configuredPublicWeb } from './public-web.ts';
import { configuredInvestigator } from './investigation.ts';
import { configuredChat } from './chat.ts';
import { diagnosticServer, loadKeys } from './server.ts';
import { configuredClassifier } from './planner.ts';

const port = Number(process.env.DIAGNOSTICS_PORT ?? 4120);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DIAGNOSTICS_PORT_INVALID');
const server = diagnosticServer(loadKeys(), configuredClassifier(), Date.now, configuredChat(), configuredInvestigator(), configuredPublicWeb());
server.listen(port, process.env.DIAGNOSTICS_HOST ?? '127.0.0.1', () => {
  console.info(JSON.stringify({ event: 'diagnostics.ready', port }));
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => server.close());
