import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { diagnosticInput } from './contracts.js';
import { TaskError } from './store.js';

export function readDiagnosticTask(request: Request, body: string) {
  const key = process.env.HARNESS_DEV_SIGNING_KEY;
  if (!key || !/^\S{32,256}$/.test(key)) throw new TaskError(404, '排障转交尚未启用。');
  const timestamp = request.headers.get('x-dev-timestamp') ?? '';
  const signature = request.headers.get('x-dev-signature') ?? '';
  if (!/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 60_000 ||
      !/^[a-f0-9]{64}$/.test(signature)) throw new TaskError(401, '签名无效。');
  const digest = createHash('sha256').update(body).digest('hex');
  const expected = createHmac('sha256', key)
    .update(['POST', new URL(request.url).pathname, timestamp, digest].join('\n')).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new TaskError(401, '签名无效。');
  const payload = diagnosticInput.safeParse(JSON.parse(body));
  if (!payload.success) throw new TaskError(400, '排障任务格式错误。');
  const { owner, source, environment, ...input } = payload.data;
  return { owner, source, input };
}
