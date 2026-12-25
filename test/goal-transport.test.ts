import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Missions } from '../src/cloud/goal/state.js';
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
