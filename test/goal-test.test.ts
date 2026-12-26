import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionIntent, goalTarget } from '../src/cloud/goal/runtime.js';


test('only registered devices accept exploration and old direct configuration is inert', t => {
  t.mock.method(Date,'now',()=>100);
  const keys=['HARNESS_BIND_HOST','HARNESS_GOAL_DEVICE','HUAHUO_AUTH_URL','HARNESS_GOAL_ANDROID'];
  const old=keys.map(k=>process.env[k]);
  t.after(()=>keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i]!}));
  Object.assign(process.env,{HARNESS_BIND_HOST:'127.0.0.1',HARNESS_GOAL_DEVICE:'',HUAHUO_AUTH_URL:'',HARNESS_GOAL_ANDROID:'old'});
  assert.equal(goalTarget(),undefined);
  process.env.HARNESS_GOAL_DEVICE='a'.repeat(64);
  assert.equal(goalTarget(),process.env.HARNESS_GOAL_DEVICE);
  assert.equal(executionIntent('你去测一下自由创作，看看有没有什么问题'),true);
  assert.equal(executionIntent('看看筛选面板关掉后列表有没有变化'),true);
  assert.equal(executionIntent('帮我复现重复提交'),true);
  assert.equal(executionIntent('请只整理测试方案'),false);
  assert.equal(executionIntent('测试筛选，不要执行'),false);
  assert.equal(executionIntent('帮我写一个自由创作改标题的用例'),false);
});
