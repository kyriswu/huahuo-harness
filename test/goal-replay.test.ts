import assert from 'node:assert/strict';
import { test } from 'node:test';
import { examples, replay } from './fixtures/goal/p0.js';

test('replay preserves observations and object identity at every restart boundary', () => {
  for (const record of Object.values(examples)) {
    const initial = replay(record);
    for (let i = 0; i <= record.length; i++) assert.deepEqual(replay(record, i), initial);
  }
  assert.equal(examples.entryOnly.some(e => e.action === 'write'), false);
  assert.equal(examples.bodyLabel[0].field, 'label');
  assert.equal(examples.textOnly.at(-1)?.field, 'body');
  assert.equal(examples.lost[2].verified, false);
  assert.equal(examples.wrongObject.at(-1)?.object, 'two');
  assert.equal(examples.disabled[0].action, 'disabled');
});

import { newMission } from '../src/cloud/goal/state.js';
import { selectBranch, readyToFinish, results } from '../src/cloud/goal/explore.js';
import { transition } from '../src/cloud/goal/navigation.js';
import { progress, alreadyTried } from '../src/cloud/goal/recovery.js';

test('a return is useful only with the requested evidence, and a repeat is not progress', () => {
  const state=newMission({id:'run',conversation:'c',app:'app',device:'device',platform:'ios',goal:'检查列表'},100);
  const page=(frame:number,label:string,rows?:'initial'|'unchanged')=>({frame,seq:frame-1,rows,version:'1',applied:true,
    items:[{id:frame+'.1',kind:'Button',label,tap:true,bounds:[frame,2,3,4] as [number,number,number,number]}]});
  state.page=page(1,'展开','initial');
  state.baselineFrame=1;
  selectBranch(state,'面板','返回列表',['return','rows'],'展开');
  const click=(next:ReturnType<typeof page>)=>{
    transition(state,{op:'tap',id:state.page!.items[0].id,frame:state.page!.frame,seq:next.seq},next);
    state.page=next;
  };
  click(page(2,'关闭'));
  click(page(3,'展开','unchanged'));
  assert.ok(readyToFinish(state));
  assert.ok(alreadyTried(state,{op:'tap',id:'3.1'}));
  const count=progress(state);
  state.checks.push({branch:state.current,scenario:'面板',frame:3,expected:'A',actual:'B',match:'exact',reason:'失败',ok:false});
  assert.equal(progress(state),count);
  state.baselineFrame=undefined;
  assert.equal(readyToFinish(state),false);
  assert.match(results(state)[0],/未核实/);
});

test('missing replay evidence cannot be replaced by a frame number or a successful button check',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查回放'},100);
  selectBranch(state,'音频','回放内容',['replay']);
  state.branches[state.current!].evidence.push(2);
  assert.equal(readyToFinish(state),false);
  state.facts.push({action:'replayMarkers',object:'test',field:'audio',value:'AC',verified:true,frame:3,branch:state.current});
  assert.equal(readyToFinish(state),true);
  state.facts[0].verified=false;
  assert.equal(readyToFinish(state),false);
});

test('a detour cannot pass an explicit target even if the menu is restored',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查帮助页的版本'},1);
  selectBranch(state,'帮助','查看版本',['opened','return'],'帮助',['版本 1']);
  const item=(id:string,label:string)=>({id,label,tap:true,kind:'Button',bounds:[1,2,3,4] as [number,number,number,number]});
  const home={frame:1,seq:0,version:'1',items:[item('1.1','菜单')]};
  const menu={...home,frame:2,seq:1,applied:true,items:[item('2.1','关闭'),item('2.2','其他功能')]};
  state.page=home;
  transition(state,{op:'tap',seq:1,frame:1,id:'1.1'},menu);
  state.page=menu;
  transition(state,{op:'tap',seq:2,frame:2,id:'2.1'},{...home,frame:3,seq:2,applied:true});
  assert.equal(readyToFinish(state),false);
  assert.match(results(state)[0],/未核实/);
  state.visits![0].targetSeen=true;
  assert.equal(readyToFinish(state),false);
  state.visits![0].via='帮助';
  assert.equal(readyToFinish(state),false);
  state.checks.push({branch:state.current,scenario:'帮助',frame:2,reason:'读取',expected:'版本 1',actual:'版本 1',ok:true,match:'exact'});
  assert.equal(readyToFinish(state),true);
  state.checks[0].frame=3;
  assert.equal(readyToFinish(state),false);
});

test('an unresolved input cannot be repeated under a new test value',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'检查输入'},1);
  const field={id:'1.1',label:'',kind:'input',hint:'网址',bounds:[1,2,3,4] as [number,number,number,number]};
  state.page={frame:1,seq:0,version:'1',items:[field]};
  state.facts.push({object:state.tag,field:'input',hint:field.hint,action:'write',value:state.tag+'-old',frame:1,verified:false});
  assert.ok(alreadyTried(state,{op:'type',id:field.id,value:state.tag+'-new'}));
});

test('a version on a parent screen cannot stand in for a version on the requested page',()=>{
  const state=newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'查看详情的版本号'},1);
  selectBranch(state,'详情','核对版本',['opened','return','version'],'详情');
  const item=(id:string,label:string,kind='Button')=>({id,label,kind,tap:true,bounds:[1,2,3,4] as [number,number,number,number]});
  const origin={version:'1.0.0',seq:0,frame:1,items:[item('1.1','详情'),item('1.2','1.0.0','StaticText')]};
  const child={version:'1.0.0',seq:1,frame:2,items:[item('2.1','返回'),item('2.2','详情','Other')],applied:true};
  const run=()=>{
    state.page=origin;
    state.visits=[];
    transition(state,{op:'tap',id:'1.1',frame:1,seq:1},child);
    state.page=child;
    transition(state,{op:'tap',id:'2.1',frame:2,seq:2},{...origin,frame:3,seq:2,applied:true});
    return readyToFinish(state);
  };
  assert.equal(run(),false);
  child.items.push(item('2.3','1.0.0','StaticText'));
  assert.equal(run(),true);
  assert.match(results(state)[0],/界面版本 1.0.0/);
});
