import { Mastra } from '@mastra/core/mastra';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { agentStorage } from '../cloud/agent-runtime.js';
import { taskId, type DevTask, type TaskInput, type VersionBinding } from './contracts.js';
import { DevStore, TaskError } from './store.js';

const input = z.object({ id: taskId, owner: z.string() });
const approval = z.object({ approved: z.literal(true) });
const planSchema = z.object({ plan: z.array(z.string()) });

function simulate(task: DevTask) {
  const checks = task.context.projects.flatMap(project => project.checks);
  return [
    '模拟 Runner 已完成。以下检查仅作演练，未实际运行。',
    '项目版本',
    ...task.context.projects.map(project => project.id + ' ' + project.revision),
    '计划检查',
    ...checks,
    '待实际验证',
    ...task.context.acceptance,
  ].join('\n');
}

export function createDevTasks(store: DevStore, storage = agentStorage) {
  const prepare = createStep({
    id: 'prepare', inputSchema: input, outputSchema: input.extend({ plan: z.array(z.string()) }),
    execute: async ({ inputData }) => {
      const task = store.get(inputData.owner, inputData.id);
      const plan = [
        ...(task.context.version ? ['从 '+task.context.version.branch+' 分出任务 '+task.context.version.task+'，PR 合回 '+task.context.version.branch] : []),
        ...task.context.projects.map(project => '核对 ' + project.id + ' 的版本和 ' + project.instructions.join('、')),
        '模拟检查 ' + task.context.projects.flatMap(project => project.checks).join('、'),
        '生成模拟报告，列出待实际验证的条件',
      ];
      return { ...inputData, plan };
    },
  });
  const waitForApproval = createStep({
    id: 'approval', inputSchema: prepare.outputSchema, outputSchema: input, resumeSchema: approval, suspendSchema: planSchema,
    execute: async ({ inputData, resumeData, suspend }) => {
      if (!resumeData?.approved) return await suspend({ plan: inputData.plan });
      return { id: inputData.id, owner: inputData.owner };
    },
  });
  const runner = createStep({
    id: 'simulate', inputSchema: input, outputSchema: z.object({ report: z.string() }),
    execute: async ({ inputData: { id, owner } }) => {
      const task = store.get(owner, id);
      if (task.status !== 'running') throw new TaskError(409, '任务尚未获批或已停止。');
      return { report: simulate(task) };
    },
  });
  const workflow = createWorkflow({
    id: 'huahuo-dev-task', inputSchema: input, outputSchema: runner.outputSchema,
  }).then(prepare).then(waitForApproval).then(runner).commit();
  // Only authenticated task routes can resume this workflow.
  new Mastra({ storage, workflows: { devTaskWorkflow: workflow }, logger: false });

  function fail(owner: string, id: string, message: string) {
    const current = store.get(owner, id);
    if (current.status === 'cancelled') return current;
    store.transition(owner, id, 'failed', { report: message });
    throw new TaskError(503, message);
  }

  return {
    store,
    async create(owner: string, data: TaskInput, source?: string,binding?:VersionBinding) {
      const { task, inserted } = store.create(owner, data, source,binding);
      if (!inserted) return task;
      const { id } = task;
      try {
        const run = await workflow.createRun({ runId: id });
        const result = await run.start({ inputData: { id, owner } });
        if (result.status === 'suspended') {
          const plan = planSchema.parse(result.steps.approval.suspendPayload).plan;
          if (plan) return store.transition(owner, id, 'awaiting-approval', { plan });
        }
      } catch {
        return fail(owner, id, '研发计划准备失败。');
      }
      return fail(owner, id, '研发任务未能进入审批。');
    },
    async approve(owner: string, id: string) {
      store.transition(owner, id, 'running');
      try {
        const run = await workflow.createRun({ runId: id });
        const result = await run.resume({ step: waitForApproval.id, resumeData: { approved: true } });
        if (result.status === 'success') return store.transition(owner, id, 'completed', result.result);
      } catch {
        return fail(owner, id, '模拟执行失败。');
      }
      return fail(owner, id, '模拟执行未完成。');
    },
    async cancel(owner: string, id: string) {
      const task = store.transition(owner, id, 'cancelled');
      const run = await workflow.createRun({ runId: id });
      await run.cancel();
      return task;
    },
  };
}
