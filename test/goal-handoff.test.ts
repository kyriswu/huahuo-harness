import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Missions } from '../src/cloud/goal/state.js';
import { exchange, exchangeSchema } from '../src/cloud/goal/transport.js';
import { stopGoal } from '../src/cloud/goal/runtime.js';

test('unlock and login wait do not restart the run or accept a late response', t => {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const missions = new Missions(db);
  const id = randomUUID(), device = 'a'.repeat(64), conversation = randomUUID();
  const initial = missions.create({id,device,conversation,app:'com.example.app',platform:'ios',goal:'测一下'});
  const observe = (assistance?:string)=>exchange(missions, exchangeSchema.parse({
    runId:id,nodeId:'mac',protocolVersion:1,leaseToken:randomUUID(),hardwareHash:device,connectionId:'usb',
    receipt:{seq:0,frame:1,items:[],version:'1',assistance},
  }));
  observe('unlock');
  observe('unlock');
  assert.equal(missions.load(id)?.state.history.length,1);
  assert.equal(missions.load(id)?.state.status,'waiting');
  observe();
  assert.equal(missions.load(id)?.state.status,'running');
  assert.equal(missions.load(id)?.state.deadline,initial.state.deadline);
  assert.equal(stopGoal(missions,id,'wrong'),false);
  assert.equal(stopGoal(missions,id,conversation),true);
  assert.deepEqual(observe(),{stop:true});
  assert.match(missions.load(id)!.state.report!,/已停止/);
});
