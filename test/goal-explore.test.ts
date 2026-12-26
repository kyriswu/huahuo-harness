import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMission } from '../src/cloud/goal/state.js';
import { selectBranch, results } from '../src/cloud/goal/explore.js';

test('a changed scenario name cannot reset the same risk or substitute for proof', () => {
  const state = newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'测一下'},100);
  assert.ok(selectBranch(state,'新建','保存后读回'));
  const branch = state.branches[state.current!];
  branch.status = 'blocked';
  assert.equal(selectBranch(state,'重新创建','保存后读回！'),false);
  assert.ok(selectBranch(state,'编辑','查看输入'));
  assert.equal(results(state).some(line=>line.startsWith('已验证')),false);
});

test('a revised risk description cannot drop the originally requested evidence',()=>{
  const state = newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'测一下'},100);
  selectBranch(state,'同一场景','保存后修改',['saved','edited']);
  selectBranch(state,'同一场景','已看到详情',['opened']);
  assert.equal(Object.keys(state.branches).length,1);
  assert.deepEqual(state.branches[state.current!].needs,['saved','edited','opened']);
});
