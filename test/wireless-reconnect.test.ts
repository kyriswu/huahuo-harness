import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import type { DeviceReport } from '../src/shared/protocol.js';

for (const platform of ['ios', 'android'] as const) test(platform + ' shares a phone only after the chosen Runner confirms its return', t => {
  let now = 1_000_000;
  const db = new HarnessStore(':memory:', { now: () => now });
  t.after(() => db.close());
  const id = 'a'.repeat(64);
  const phone: DeviceReport = { id, hardwareHash: id, connectionId: 'paired-phone', platform, model: 'test',
    debugTransport: 'wireless', connection: 'connected', readiness: 'ready' };
  const beat = (node: string, devices: DeviceReport[]) => db.heartbeat(node, devices, [], node, undefined, [], undefined, true);
  const guide = () => db.listDevices(id, undefined, true)[0].wirelessReconnect;
  beat('mac-a', [phone]); beat('mac-a', []);
  assert.deepEqual(db.wirelessPolicy('mac-a').hold, []);
  beat('mac-b', [{...phone, debugTransport:'usb'}]); beat('mac-b', []);
  assert.deepEqual(guide()?.nodes.map(n => n.id), ['mac-a','mac-b']);
  assert.deepEqual(db.wirelessPolicy('mac-b').hold, [id]);
  beat('mac-c', [phone]); // A newly seen Mac also needs a choice once the phone is shared.
  assert.equal(db.listDevices()[0].connection, 'offline');
  assert.deepEqual(guide()?.nodes.map(n => n.id), ['mac-a','mac-b','mac-c']);
  assert.deepEqual(db.wirelessPolicy('mac-c').hold, [id]);
  assert.throws(() => db.requestWirelessConnection(id,'unknown'));
  db.requestWirelessConnection(id,'mac-b');
  assert.throws(() => db.requestWirelessConnection(id,'mac-a'));
  assert.deepEqual(db.wirelessPolicy('mac-b')[platform], [id]);
  beat('mac-a',[phone]); // Native ADB/CoreDevice may reconnect on both Macs.
  assert.equal(db.listDevices()[0].connection,'offline');
  beat('mac-b',[phone]);
  assert.equal(db.listDevices()[0].nodeId,'mac-b');
  assert.equal(guide(),undefined);
  assert.throws(() => db.requestWirelessConnection(id,'mac-a'));
  beat('mac-b',[]);
  db.requestWirelessConnection(id,'mac-a');
  const old=guide()!.pending!;
  db.requestWirelessConnection(id,'mac-a', old.expiresAt);
  assert.deepEqual(db.wirelessPolicy('mac-a').hold,[id]);
  now += 100;
  db.requestWirelessConnection(id,'mac-a');
  assert.throws(() => db.requestWirelessConnection(id,'mac-a', old.expiresAt));
  now += 90_001;
  beat('mac-a',[]); beat('mac-b',[]);
  assert.equal(guide()?.pending,undefined);
  assert.deepEqual(db.wirelessPolicy('mac-a').hold,[id]);
});

test('a shared phone keeps its offline and manual-only Macs visible without granting them a connection', t => {
  let now = 1_000_000;
  const db = new HarnessStore(':memory:', { now: () => now, heartbeatMs: 10_000 });
  t.after(() => db.close());
  const id = 'b'.repeat(64);
  const phone: DeviceReport = { id, hardwareHash: id, connectionId: 'test-usb', platform: 'ios', model: 'iPhone',
    debugTransport: 'usb', connection: 'connected', readiness: 'ready' };
  const beat = (mac: string, phones: DeviceReport[] = [], capable = true) =>
    db.heartbeat(mac, phones, [], mac, undefined, [], undefined, capable);
  const choice = (scope?: string) => db.listDevices(id, scope, true)[0].wirelessReconnect;
  beat('mac-a', [phone]);
  now += 10_001;
  beat('mac-b', [phone]); beat('mac-b');
  beat('mac-c', [phone], false); beat('mac-c', [], false);
  beat('mac-new');

  assert.deepEqual(choice()?.nodes.map(n => n.id), ['mac-b']);
  assert.deepEqual(choice()?.unavailableNodes, [
    { id: 'mac-a', name: 'mac-a', reason: 'offline' },
    { id: 'mac-c', name: 'mac-c', reason: 'manual' },
  ]);
  assert.deepEqual(choice('mac-a')?.unavailableNodes?.map(n => n.id), ['mac-a']);
  for (const mac of ['mac-a', 'mac-c', 'mac-new']) assert.throws(() => db.requestWirelessConnection(id, mac));
  assert.equal(choice()?.pending, undefined);

  db.requestWirelessConnection(id, 'mac-b');
  const expiresAt = choice()!.pending!.expiresAt;
  now += 10_001;
  assert.equal(choice('mac-a'), undefined);
  assert.deepEqual(choice()?.nodes, []);
  assert.equal(choice()?.pending?.nodeId, 'mac-b');
  db.requestWirelessConnection(id, 'mac-b', expiresAt);
  assert.equal(choice()?.unavailableNodes?.length, 3);
  beat('mac-a');
  assert.equal(choice()?.pending, undefined);
  db.requestWirelessConnection(id, 'mac-a');
  assert.deepEqual(db.wirelessPolicy('mac-a').ios, [id]);
  assert.deepEqual(db.wirelessPolicy('mac-b').ios, []);
  beat('mac-a', [{ ...phone, debugTransport: 'wireless' }]);
  assert.equal(choice(), undefined);
  beat('mac-a');
  beat('mac-new', [phone]);
  assert.equal(db.listDevices(id)[0].nodeId, 'mac-new');
  assert.equal(db.listDevices(id).length, 1);
});
