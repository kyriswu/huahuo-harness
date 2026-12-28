import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { adminSession } from '../cloud/admin-auth.js';
import { ownerId, projectOptions, taskId, taskInput } from './contracts.js';
import { createDevTasks } from './workflow.js';
import { DevStore, TaskError } from './store.js';

let service: ReturnType<typeof createDevTasks> | undefined;
export function devTasks(path: string) {
  if (!service) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    service = createDevTasks(new DevStore(path));
  }
  return service;
}

export function devEnabled() {
  return process.env.HARNESS_DEV_ENABLED === 'true';
}

export function devOwner(request: Request) {
  if (!devEnabled()) throw new TaskError(404, '研发任务尚未启用。');
  const session = adminSession(request);
  if (!session || request.headers.has('authorization')) throw new TaskError(403, '请使用管理后台登录。');
  const subject = session.subject;
  return ownerId(subject ? subject.tenantKey + '/' + subject.openId : 'local-admin');
}

export function devId(id: string) {
  if (!taskId.safeParse(id).success) throw new TaskError(400, '任务编号无效。');
  return id;
}

export const devSchemas = { create: taskInput.extend({binding:z.strictObject({id:z.uuid(),task:z.string().min(1).max(40)}).optional()}), action: z.strictObject({}) };
export { projectOptions };
