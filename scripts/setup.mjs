import { randomBytes, scryptSync } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const envPath = new URL('../.env', import.meta.url);
const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');

function adminPasswordAssignment() {
  const password = process.env.HARNESS_SETUP_ADMIN_PASSWORD ?? '123456';
  if (!password || password.length > 256) throw new Error('Harness Admin password must contain 1–256 characters');
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return 'HARNESS_ADMIN_PASSWORD_HASH=' + salt.toString('hex') + ':' + hash.toString('hex');
}

const config = template.replace(/^(HARNESS_(?:OPERATOR|RUNNER)_TOKEN)=$/gm,
  (_, name) => name + '=' + randomBytes(32).toString('hex'))
  .replace(/^HARNESS_ADMIN_PASSWORD_HASH=$/m, adminPasswordAssignment);
try {
  writeFileSync(envPath, config, { flag: 'wx', mode: 0o600 });
  console.log('已生成 .env，Admin 可使用账号和密码登录。');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  const current = readFileSync(envPath, 'utf8');
  if (parseEnv(current).HARNESS_ADMIN_PASSWORD_HASH) {
    console.log('已有 .env 和 Admin 登录配置。');
  } else {
    const separator = current && !current.endsWith('\n') ? '\n' : '';
    appendFileSync(envPath, separator + adminPasswordAssignment() + '\n', { mode: 0o600 });
    console.log('已在 .env 中添加 Admin 登录配置。');
  }
}
