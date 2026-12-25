import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMission } from '../src/cloud/goal/state.js';
import { selectBranch } from '../src/cloud/goal/explore.js';
import { afterAttempt, alreadyTried, blockOrRetry } from '../src/cloud/goal/recovery.js';

test('stalled navigation is not retried and an independent branch remains executable', () => {
  const state = newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'测一下'},100);
  const item = {id:'1.1',label:'排版',tap:true,kind:'Button',bounds:[1,2,3,4] as [number,number,number,number]};
  const page = state.page = {seq:0,frame:1,version:'1',items:[item]};
  const cmd = {seq:1,frame:1,op:'tap',id:item.id};
  selectBranch(state,'排版','格式保留');
  afterAttempt(state,cmd,{...page,seq:1,frame:2,items:[{...item,id:'2.1'}]});
  assert.equal(alreadyTried(state,cmd),true);
  blockOrRetry(state,'找不到其他入口');
  assert.equal(state.current,undefined);
  assert.ok(selectBranch(state,'保存','重开回读'));
});
