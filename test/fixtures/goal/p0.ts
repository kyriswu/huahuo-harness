// Synthetic controls only. Frame numbers from the original runs are deliberately omitted.
export type Sample = { object: string; action: string; field: string; value: string; verified?: boolean };
const event = (action: string, field: string, value: string, object = 'one'): Sample =>
  ({ action, field, value, object, verified: true });
const old = event('read', 'title', 'A');
const write = event('write', 'title', 'B');
const save = event('save', '', '');
const reopen = event('reopen', '', '');
const read = event('read', 'title', 'B');

export const examples = {
  changed: [old, write, save, reopen, read],
  entryOnly: [old, event('tap', 'button', '编辑'), old],
  wrongObject: [old, write, save, reopen, { ...read, object: 'two' }],
  wrongField: [old, { ...write, field: 'body' }, save, reopen, read],
  bodyLabel: [event('read', 'label', '正文')],
  styled: [event('format', 'style', 'bold'), save, reopen, event('read', 'style', 'bold')],
  textOnly: [event('format', 'style', 'bold'), save, reopen, event('read', 'body', 'A')],
  carousel: [event('read', 'banner', 'A'), event('read', 'banner', 'B')],
  disabled: [event('disabled', 'button', '保存')],
  lost: [old, write, { ...save, verified: false }, event('background', '', '')],
};

export function replay(record: Sample[], pause = record.length) {
  const events = record.map((event, index) => ({ ...event, time: 1000 + index, seq: index + 1 }));
  const persisted = JSON.parse(JSON.stringify(events.slice(0, pause))) as typeof events;
  const trace = [...persisted, ...events.slice(pause)];
  if (trace.some((entry, index) => entry.seq !== index + 1)) throw new Error('out of order');
  return trace;
}
