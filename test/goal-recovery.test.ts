import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMission } from '../src/cloud/goal/state.js';
import { selectBranch } from '../src/cloud/goal/explore.js';
import { afterAttempt, alreadyTried, blockOrRetry, nextAction } from '../src/cloud/goal/recovery.js';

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

test('a failed local exit becomes eligible after a verified detour, but a write does not',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'探索'},100);
  const item={id:'1.1',label:'关闭预览',role:'dismiss' as const,tap:true,kind:'Button',bounds:[1,2,3,4] as [number,number,number,number]};
  const page=state.page={seq:0,frame:1,version:'1',items:[item,{...item,id:'1.2',label:'保存',role:undefined}]};
  const close={seq:1,frame:1,op:'tap',id:item.id}, save={...close,id:'1.2'};
  afterAttempt(state,save,{...page,seq:1,frame:2,error:'回执丢失'});
  afterAttempt(state,close,{...page,seq:1,frame:2,error:'动画'});
  assert.ok(alreadyTried(state,close));
  const detour={...page,frame:3,seq:2,items:[{...item,id:'3.1',label:'收起浮层'}]};
  state.page=detour;
  afterAttempt(state,{...close,id:'3.1',seq:3,frame:3},{...page,applied:true,frame:4,seq:3});
  state.page=page;
  assert.equal(alreadyTried(state,close),false);
  assert.equal(alreadyTried(state,save),true);
});

test('a rotating banner cannot re-enable a failed action on a stable control',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'探索'},100);
  const item={id:'1.1',label:'分类',tap:true,kind:'Button',bounds:[1,2,3,4] as [number,number,number,number]};
  const page=state.page={seq:0,frame:1,version:'1',items:[item,{...item,id:'1.2',label:'推荐一'}]};
  const next={...page,seq:1,frame:2,applied:true,items:[{...item,id:'2.1'},{...item,id:'2.2',label:'推荐二'}]};
  afterAttempt(state,{seq:1,frame:1,op:'tap',id:item.id},next);
  state.page=next;
  assert.equal(alreadyTried(state,{op:'tap',id:'2.1'}),true);
});

test('a command invalidated by restart is not a failed tap on the refreshed frame',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查页面'},100);
  const item={id:'1.1',kind:'Button',tap:true,label:'返回',bounds:[1,2,3,4] as [number,number,number,number]};
  state.page={version:'1',seq:0,frame:1,items:[item]};
  const result={...state.page,seq:1,frame:2,items:[{...item,id:'2.1'}],recovered:true,error:'重连后现场已更新，原指令未执行'};
  afterAttempt(state,{op:'tap',id:item.id,seq:1,frame:1},result);
  state.page=result;
  assert.equal(alreadyTried(state,{op:'tap',id:'2.1'}),false);
});

test('repeated route failure preserves the original task and allows a new live target',()=>{
  const s=newMission({id:'a',conversation:'c',app:'app',device:'dev',platform:'ios',goal:'访问面板'},1);
  selectBranch(s,'面板','检查内容',['opened'],'面板');
  s.objective=s.current;
  blockOrRetry(s,'菜单不可用');
  blockOrRetry(s,'控件被遮挡');
  assert.equal(s.current,s.objective);
  assert.equal(s.branches[s.objective!].status,'active');
  s.page={frame:6,seq:2,version:'1',items:[{id:'6.1',label:'面板',kind:'Button',tap:true,bounds:[1,2,3,4]}]};
  assert.deepEqual(nextAction(s,0),{op:'tap',id:'6.1'});
  s.page.items.push({...s.page.items[0],id:'6.2'});
  assert.equal(nextAction(s,0),undefined);
});
