import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessReadback } from '../src/cloud/goal/verdict.js';
import { replay, examples } from './fixtures/goal/p0.js';

test('offline readback regression detects observed losses and rollbacks while rejecting missing context',()=>{
 const target={kind:'persistent',object:'one',field:'title',value:'B',requireChange:true} as const;
 const samples = Array.from({length:10},(_,i)=>{
   const sample=examples.changed.map(f=>({...f,object:'record-'+i}));
   const expected={...target,object:'record-'+i};
   const altered=sample.map((f,n)=>n===4?{...f,value:i%2?'':'A'}:f);
   return {expected, sample,altered};
 });
 let found=0, falseAlarm=0;
 for (const {expected,sample,altered} of samples) {
   const observed=assessReadback(replay(altered),expected);
   if(observed.result==='疑似缺陷') found++;
   for (const normal of [sample,[...sample,{...sample[4],object:'unrelated',value:'C'}]]) {
     const result=assessReadback(replay(normal),expected);
     if(result.result!=='已验证')falseAlarm++;
   }
   for (const missing of [altered.slice(0,-1), altered.filter(f=>f.action!=='reopen'),altered.map((f,i)=>i===4?{...f,verified:false}:f)]) {
     assert.equal(assessReadback(replay(missing),expected).result,'未核实');
   }
 }
 assert.equal(found,10);
 assert.equal(falseAlarm,0);
});
