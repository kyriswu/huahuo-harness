import { startSupervisorHost, supervisorFork } from '../case-supervisor-fixture.js';
const [, , path, mode] = process.argv;
let calls = 0;
const host = await startSupervisorHost(path, async () => {
  calls++;
  if (mode === 'interrupt') {
    process.send!('model-started');
    await new Promise<void>(() => {});
  }
});
const choices = await Promise.all([host.supervisor.decide(supervisorFork), host.supervisor.decide(supervisorFork)]);
await host.close();
process.send!({ choices, calls });
process.disconnect!();
