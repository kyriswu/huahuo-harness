import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
const config = template.replace(/^(HARNESS_(?:OPERATOR|RUNNER)_TOKEN)=$/gm,
  (_, name) => `${name}=${randomBytes(32).toString('hex')}`);
try {
  writeFileSync(new URL('../.env', import.meta.url), config, { flag: 'wx', mode: 0o600 });
  console.log('已生成 .env。HARNESS_OPERATOR_TOKEN 用于登录本机 Admin。');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('已有 .env，保留现有配置。');
}
