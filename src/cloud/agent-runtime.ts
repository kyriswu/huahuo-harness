import { harnessModels, visionRecoveryEnabled } from './model-selection.js';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LibSQLStore } from '@mastra/libsql';
import { CaseAgentMemory } from './agent-memory.js';
import { createCaseSupervisor, setCaseSupervisor } from './case-supervisor.js';

// Packaged launchers provide a root. A direct launch may instead supply only
// HARNESS_DB_PATH. Imports without either opt-in stay isolated in memory.
const root = process.env.HARNESS_PROJECT_ROOT;
const configured = process.env.HARNESS_DB_PATH;
const stateFile = (root || configured) && configured !== ':memory:'
  ? resolve(root || process.cwd(), configured || '.harness/cloud.sqlite') : undefined;
if (stateFile) mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
const agentFile = stateFile && stateFile + '.mastra.sqlite';
export const agentStorage = new LibSQLStore({
  id: 'huahuo-case-agents', url: agentFile ? pathToFileURL(agentFile).href : ':memory:',
});
const { vision, utility } = harnessModels();
const model = process.env.OPENAI_API_KEY && vision?.startsWith('openai/') ? vision as `openai/${string}` : undefined;
const summaryModel = model && utility?.startsWith('openai/') ? utility as `openai/${string}` : undefined;
const memory = new CaseAgentMemory({ storage: agentStorage, model: summaryModel });
export const getCaseAgentMemory = () => memory;
export const caseSupervisor = model && visionRecoveryEnabled()
  ? createCaseSupervisor({ model, routingModel:summaryModel, dbPath: stateFile || ':memory:' }) : undefined;
if (caseSupervisor) setCaseSupervisor(caseSupervisor);

// The device receipt is authoritative. A failure of the advisory memory
// must never trigger another phone action or turn a passing step into a failure.
export async function rememberCaseEvent(event: Parameters<CaseAgentMemory['record']>[0]) {
  try { await memory.record(event); }
  catch { console.warn('Case agent memory could not record an accepted device event.'); }
}
