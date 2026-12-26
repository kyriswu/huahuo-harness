import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMission } from '../src/cloud/goal/state.js';
import { recordData, recordReopen } from '../src/cloud/goal/data.js';

test('only a verified field observation can produce a write fact', () => {
  const state = newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'测一下'},100);
  const item = {id:'1.1',label:'',kind:'input',bounds:[1,2,3,4] as [number,number,number,number]};
  const page = state.page = {seq:0,frame:1,version:'1',items:[item]};
  const command = {seq:1,frame:1,op:'type',id:item.id,value:state.tag+'-note'};
  recordData(state,command,{...page,seq:1,frame:2});
  assert.equal(state.facts.length,0);
  recordData(state,command,{...page,seq:1,frame:2,applied:true});
  assert.equal(state.facts[0].verified,false);
  recordData(state,command,{...page,seq:1,frame:2,applied:true,items:[{...item,label:command.value}]});
  assert.equal(state.facts[1].verified,true);
});

test('the second note cannot provide missing readback evidence for the first one', () => {
  const state = newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'测一下'},100);
  const a = state.tag+'-one', b = state.tag+'-two';
  const control = (label:string, i:number) => ({id:'4.'+i,label,kind:'Button',tap:true,bounds:[1,2,3,4] as [number,number,number,number]});
  state.page = {seq:3,frame:4,version:'1',items:[control(a,1),control(b,2)]};
  for (const object of [a,b]) {
    state.facts.push({object,field:'input',value:object,action:'write',verified:true});
    state.facts.push({object,field:'',value:'',action:'save',verified:true});
  }
  const result = {seq:4,frame:5,version:'1',applied:true,items:[
    {...control(b,1),tap:false},{...control(a,2),tap:false},
  ]};
  recordReopen(state,{op:'tap',id:'4.2',seq:4,frame:4},result);
  assert.deepEqual(state.facts.filter(f=>f.action==='read').map(f=>f.object),[b]);
});

test('a combined card is only a locator and readback may span detail and menu', () => {
  const state = newMission({id:'run',conversation:'chat',app:'app',device:'device',platform:'ios',goal:'测一下'},100);
  const title = state.tag + '-title', body = state.tag + '-body';
  const item = (id:string,label:string,kind:string,tap=false) =>
    ({id,label,kind,tap,bounds:[1,2,3,4] as [number,number,number,number]});
  state.facts.push(
    {object:title,field:'input',value:title,action:'write',verified:true},
    {object:title,field:'editor',value:body,action:'write',verified:true},
    {object:title,field:'',value:'',action:'save',verified:true},
  );
  state.page = {seq:3,frame:4,version:'1',items:[item('4.1',title+' '+body,'Other',true)]};
  const detail = {seq:4,frame:5,version:'1',applied:true,items:[
    item('5.1','返回','Button',true),item('5.2','更多','Button',true),item('5.3',body,'StaticText'),
  ]};
  recordReopen(state,{op:'tap',id:'4.1',seq:4,frame:4},detail);
  assert.deepEqual(state.facts.filter(f=>f.action==='read').map(f=>f.value),[body]);
  state.page = detail;
  const menu = {...detail,seq:5,frame:6,items:[item('6.1',title,'StaticText',true)]};
  recordReopen(state,{op:'tap',id:'5.2',seq:5,frame:5},menu);
  assert.deepEqual(state.facts.filter(f=>f.action==='read').map(f=>f.value),[body,title]);
  state.page = detail;
  recordReopen(state,{op:'tap',id:'5.1',seq:6,frame:5},{...detail,seq:6,frame:7,items:[item('7.1',title,'Other',true)]});
  assert.equal(state.reopened,undefined);
});
