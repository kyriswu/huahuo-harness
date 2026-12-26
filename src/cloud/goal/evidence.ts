import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

function evidenceDir(id: string) {
  return resolve(process.env.HARNESS_GOAL_EVIDENCE || '.harness/goals', z.uuid().parse(id));
}

export function recordShot(id: string, frame: number, encoded: string) {
  const data = Buffer.from(encoded, 'base64');
  if (data.subarray(0,8).toString('hex') !== '89504e470d0a1a0a') throw Error('截图不可用');
  const dir = evidenceDir(id);
  mkdirSync(dir, {recursive:true, mode:0o700});
  const file = join(dir, String(frame).padStart(3, '0') + '.png');
  if (!existsSync(file)) writeFileSync(file, data, {flag:'wx',mode:0o600});
}

export function goalEvidence(id: string) {
  if (!process.env.HARNESS_GOAL_DEVICE || !z.uuid().safeParse(id).success) return [];
  const dir = evidenceDir(id);
  if (!existsSync(dir)) return [];
  // Earlier local runs used descriptive filenames.
  return readdirSync(dir).filter(name => /^\d{2,3}(?:-[a-z-]+)?\.png$/.test(name)).sort()
    .map(name => ({ key: name.slice(0, -4), label: '现场 ' + name.split(/[.-]/)[0] }));
}

export function goalScreenshot(id: string, key: string) {
  if (!goalEvidence(id).some(shot => shot.key === key)) return;
  return readFileSync(join(evidenceDir(id), key + '.png')).toString('base64');
}

