import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMission } from '../src/cloud/goal/state.js';
import { recordData } from '../src/cloud/goal/data.js';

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
