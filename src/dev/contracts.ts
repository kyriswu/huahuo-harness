import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import bundled from './registry.json' with { type: 'json' };

function loadRegistry() {
  const path = process.env.HARNESS_DEV_REGISTRY_PATH;
  if (!path || process.env.HARNESS_DEV_ENABLED !== 'true') return bundled;
  const valid = z.strictObject({
    version: z.literal(1),
    repositories: z.array(z.strictObject({
      id: z.string(), alias: z.string(), repository: z.string(), referenceBranch: z.string(),
      revision: z.string().regex(/^[a-f0-9]{40}$/), runtime: z.string(), instructions: z.array(z.string()),
      dependencies: z.array(z.string()), checks: z.array(z.string()), capabilities: z.array(z.string()),
      sdkVersionFile: z.string().optional(),
    })).length(bundled.repositories.length),
  }).parse(JSON.parse(readFileSync(path, 'utf8')));
  const aliases = new Set(valid.repositories.map(project => project.alias));
  for (const project of valid.repositories) {
    const approved = bundled.repositories.find(item => item.alias === project.alias);
    if (!approved || aliases.size !== bundled.repositories.length ||
        project.dependencies.some(dep => !aliases.has(dep) || dep === project.alias) ||
        Object.entries(approved).some(([field, value]) => !['revision', 'dependencies'].includes(field)
          && JSON.stringify(Reflect.get(project, field)) !== JSON.stringify(value)) ||
        approved.sdkVersionFile !== project.sdkVersionFile) {
      throw new Error('Invalid development registry');
    }
  }
  return valid;
}

const registry = loadRegistry();
const projects = new Map(registry.repositories.map(project => [project.alias, project]));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) => z.string().trim().min(1).max(max);
export const taskInput = z.strictObject({
  title: text(160),
  summary: text(2400),
  repositories: z.array(z.string().refine(alias => projects.has(alias))).min(1).max(projects.size)
    .refine(items => new Set(items).size === items.length),
  acceptance: z.array(text(240)).min(1).max(8),
  evidenceRefs: z.array(digest).max(20).default([]),
});
export type TaskInput = z.output<typeof taskInput>;
export const diagnosticInput = taskInput.extend({
  owner: digest,
  source: digest,
  environment: z.literal('test'),
});
export const taskId = z.uuid();
export const ownerId = (subject: string) => createHash('sha256').update(subject).digest('hex');
export interface VersionBinding { id:string; task:string; branch:string; revision:string; acceptance:string; needs:string[] }
export function contextFor(input: TaskInput,binding?:VersionBinding) {
  return {
    ...input,
    registryVersion: registry.version,
    ...(binding && { version:binding }),
    projects: input.repositories.map(alias => {
      const project=projects.get(alias)!;
      return alias==='server' && binding ? {...project,referenceBranch:binding.branch,revision:binding.revision} : project;
    }),
  };
}
export type TaskContext = ReturnType<typeof contextFor>;
export const projectOptions = registry.repositories.map(({ id, alias }) => ({ id, alias }));
export type Status = 'created' | 'awaiting-approval' | 'running' | 'completed' | 'cancelled' | 'failed';
export interface DevTask {
  id: string;
  context: TaskContext;
  status: Status;
  createdAt: number;
  plan?: string[];
  report?: string;
  events: { status: Status; at: number; actor: string }[];
}
