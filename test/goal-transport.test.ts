import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Missions } from '../src/cloud/goal/state.js';
import { setObjective } from '../src/cloud/goal/runtime.js';
import { complete } from '../src/cloud/goal/explore.js';
import { dispatch, exchange, exchangeSchema } from '../src/cloud/goal/transport.js';

test('receipts are ordered, idempotent and restricted to the original build', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const missions = new Missions(db);
  const id = randomUUID(), device = 'a'.repeat(64);
  missions.create({id, conversation:randomUUID(), device, platform:'ios', app:'com.example.app',goal:'测一下筛选'});
  const read = (seq:number, frame:number, version='1')=>exchangeSchema.parse({
    nodeId:'mac',protocolVersion:1,runId:id,leaseToken:randomUUID(),hardwareHash:device,connectionId:'usb',
    receipt:{seq,frame,version,items:[{id:frame+'.1',kind:'Button',label:'筛选',tap:true,bounds:[1,2,3,4]}]},
  });
  const first = read(0,1);
  exchange(missions, first);
  const pending = dispatch(missions,id,{op:'tap',id:'1.1'},AbortSignal.timeout(1000));
  assert.deepEqual(exchange(missions, first),{action:{op:'tap',id:'1.1',seq:1,frame:1}});
  assert.equal(exchange(missions,read(2,3)),undefined);
  assert.equal(exchange(missions,read(1,2,'2')),undefined);
  const receipt = read(1,2);
  receipt.receipt.applied=true;
  exchange(missions,receipt);
  exchange(missions,receipt);
  assert.equal((await pending).frame,2);
  assert.equal(missions.load(id)?.state.actions,1);
});

test('same-run reconnect refreshes stale controls without replaying any pending command', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const missions = new Missions(db);
  const id = randomUUID(), device = 'a'.repeat(64);
  const initial = missions.create({id, conversation:randomUUID(), device, platform:'ios', app:'com.example.app',goal:'测一下搜索'});
  const read = (frame:number, recovered=false)=>exchangeSchema.parse({
    nodeId:'mac',protocolVersion:1,runId:id,leaseToken:randomUUID(),hardwareHash:device,connectionId:'usb',
    receipt:{seq:0,frame,version:'1',recovered,items:[{id:frame+'.1',kind:'Button',label:'取消',tap:true,bounds:[1,2,3,4]}]},
  });
  exchange(missions,read(1));
  const pending = dispatch(missions,id,{op:'tap',id:'1.1'},AbortSignal.timeout(1000));
  assert.deepEqual(exchange(missions,read(2,true)),{});
  assert.match((await pending).error!,/未执行/);
  assert.equal(exchange(missions,read(1)),undefined);
  assert.equal(missions.load(id)?.state.actions,0);
  assert.equal(missions.load(id)?.state.deadline,initial.state.deadline);
  assert.equal(missions.load(id)?.state.page?.frame,2);
});

test('a delayed update can complete a single tap without attributing a second action to the device',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const missions=new Missions(db);
  const id=randomUUID(), device='a'.repeat(64);
  missions.create({id,conversation:randomUUID(),device,platform:'ios',app:'example',goal:'展开详情查看说明'});
  const read=(seq:number,label:string)=>exchange(missions,exchangeSchema.parse({
    nodeId:'mac',protocolVersion:1,runId:id,leaseToken:randomUUID(),hardwareHash:device,connectionId:'usb',
    receipt:{seq,frame:seq+1,version:'1',applied:seq===1,items:[{id:(seq+1)+'.1',kind:'Button',label,tap:true,bounds:[1,2,3,4]}]},
  }));
  read(0,'详情');
  missions.update(id,missions.load(id)!.revision,s=>setObjective(s,{name:'详情',risk:'说明缺失',needs:['opened'],target:'详情',observations:['说明']}));
  const tap=dispatch(missions,id,{op:'tap',id:'1.1'},AbortSignal.timeout(1000));
  read(1,'详情');
  await tap;
  const wait=dispatch(missions,id,{op:'wait'},AbortSignal.timeout(1000));
  read(2,'说明');
  await wait;
  const s=missions.load(id)!.state;
  assert.equal(s.actions,1);
  assert.equal(s.visits?.length,1);
  assert.equal(s.visits?.[0].frame,3);
  assert.ok(complete(s,s.objective!));
});
