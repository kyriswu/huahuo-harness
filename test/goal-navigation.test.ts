import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exitControl, guidance, transition } from '../src/cloud/goal/navigation.js';
import { newMission } from '../src/cloud/goal/state.js';
import type { Receipt } from '../src/cloud/goal/transport.js';

function view(frame:number, ...labels:string[]):Receipt {
  return {frame,seq:frame-1,version:'1',applied:true,items:labels.map((label,i)=>({
    id:frame+'.'+(i+1),kind:'Button',label,tap:true,bounds:[0,frame,20,frame+20],
  }))};
}

test('local exit beats page exit without inventing a choice between competing actions',()=>{
  const page=view(1,'返回','关闭轨道','调整幅度');
  page.items[1].role='dismiss';
  assert.equal(exitControl(page)?.label,'关闭轨道');
  page.items[2].role='dismiss';
  assert.equal(exitControl(page),undefined);
  assert.equal(exitControl(view(2,'取消订单','关闭账号')),undefined);
  assert.equal(exitControl(view(3,'Back','Cancel'))?.label,'Cancel');
});

test('navigation remembers an unfamiliar route across frame changes without proving persistence',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'探索声音设置'},1);
  state.page=view(1,'均衡器','混响');
  const other=view(2,'低频','返回');
  transition(state,{op:'tap',id:'1.1',frame:1,seq:1},other);
  state.page=other;
  const original=view(3,'混响','均衡器');
  transition(state,{op:'tap',id:'2.2',frame:2,seq:2},original);
  state.page=original;
  assert.deepEqual(guidance(state).fresh,['混响']);
  assert.equal(state.visits?.[0].restored,3);
  assert.deepEqual(state.facts,[]);
  transition(state,{op:'tap',id:'3.1',frame:3,seq:3},{...other,error:'未执行'});
  assert.deepEqual(guidance(state).fresh,['混响']);
});

test('a batch yields when a new capability would otherwise be skipped',async()=>{
  const { unplannedChoices } = await import('../src/cloud/goal/navigation.js');
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'探索新页面'},Date.now());
  const page=view(2,'返回','扫描','录入');
  page.items[0].role='dismiss';
  page.items[1].role='camera';
  page.items[2].role='dictate';
  page.items[2].tap=false;
  state.page=page;
  assert.deepEqual(unplannedChoices(state,1,true),['扫描']);
  assert.deepEqual(unplannedChoices(state,2,true),[]);
  assert.deepEqual(unplannedChoices(state,1,false),[]);
  transition(state,{op:'tap',id:'2.2',frame:2,seq:2},view(3,'取消'));
  assert.deepEqual(unplannedChoices(state,1,true),[]);
});

test('two different overlays with only their local exit enabled are different routes',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'探索画板'},1);
  const panel=view(1,'关闭色板'), home=view(2,'色板','图层'), layers=view(3,'关闭图层');
  panel.items[0].role=layers.items[0].role='dismiss';
  state.page=panel;
  transition(state,{op:'tap',id:'1.1',frame:1,seq:1},home);
  state.page=home;
  transition(state,{op:'tap',id:'2.2',frame:2,seq:2},layers);
  assert.equal(state.history.length,0);
  assert.notEqual(state.visits?.[0].from,state.visits?.[1].to);
});

test('checking the opener before dismissing a new surface is inconclusive', async()=>{
  const { prematureReturnCheck, recoverableExit } = await import('../src/cloud/goal/navigation.js');
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'探索画板'},Date.now());
  const home=view(1,'颜色','绘图'), panel=view(2,'关闭色板');
  panel.items[0].role='dismiss';
  state.page=home;
  transition(state,{op:'tap',id:'1.1',frame:1,seq:1},panel);
  state.page=panel;
  assert.ok(prematureReturnCheck(state,'检查返回后原入口'));
  assert.equal(prematureReturnCheck(state,'检查面板上的颜色'),false);
  assert.equal(recoverableExit(state,0),undefined);
  assert.equal(recoverableExit(state,1)?.id,'2.1');
  state.page=home;
  assert.equal(prematureReturnCheck(state,'返回后原入口'),false);
});

test('a changed carousel and an input that loses its hint do not hide a verified return',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查输入'},1);
  state.page=view(1,'入口','列表','工具','推荐一');
  const child=view(2,'取消','');
  child.items[1].kind='input';
  child.items[1].hint='输入';
  transition(state,{op:'tap',id:'1.1',frame:1,seq:1},child);
  state.page={...child,frame:3,items:[{...child.items[0],id:'3.1'},{...child.items[1],hint:'',label:'本轮值'}]};
  transition(state,{op:'tap',id:'3.1',frame:3,seq:3},view(4,'入口','列表','工具','推荐二'));
  assert.equal(state.visits?.[0].restored,4);
});

test('another object with the same layout cannot satisfy a return',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查对象'},1);
  const label=state.tag+'-one';
  state.reopened={object:label,frame:1};
  state.facts.push({action:'read',field:'title',value:label,verified:true,object:label,frame:1});
  state.page=view(1,'更多','返回',label);
  const panel=view(2,'关闭');
  panel.items[0].role='dismiss';
  transition(state,{op:'tap',seq:1,frame:1,id:'1.1'},panel);
  state.page=panel;
  transition(state,{op:'tap',seq:2,frame:2,id:'2.1'},view(3,'更多','返回',state.tag+'-two'));
  assert.equal(state.visits?.[0].restored,undefined);
});

test('return through a nested modal closes both legs and does not repeat on a changed banner',async()=>{
  const { alreadyTried } = await import('../src/cloud/goal/recovery.js');
  const { selectBranch,readyToFinish }=await import('../src/cloud/goal/explore.js');
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查地址导入并取消'},1);
  selectBranch(state,'输入','取消后原列表不变',['input','opened','return','rows'],'地址导入');
  state.page=view(1,'新建','搜索','菜单','推荐甲');
  state.baselineFrame=1;
  const menu=view(2,'输入地址','关闭');
  const child=view(3,'关闭地址导入','从地址导入内容');
  child.items[0].role='dismiss';
  child.items[1].kind='StaticText';
  const step=(next:Receipt)=>{
    transition(state,{op:'tap',id:state.page!.items[0].id,frame:state.page!.frame,seq:next.seq},next);
    state.page=next;
  };
  step(menu);
  step(child);
  state.facts.push({action:'write',field:'input',object:'one',value:'one',frame:4,verified:true,branch:state.current});
  step({...view(5,'新建','搜索','菜单','推荐乙'),rows:'unchanged'});
  assert.equal(state.visits?.[0].restored,5);
  assert.equal(state.visits?.[1].through,5);
  assert.ok(readyToFinish(state));
  assert.ok(alreadyTried(state,{op:'tap',id:'5.1'}));
});
