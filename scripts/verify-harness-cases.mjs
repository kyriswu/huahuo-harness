// Run this file with Node and an installed local huahuo-harness checkout.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const usage = 'node verify-harness-cases.mjs CASE.md [--repo PATH] [--platform ios|android|both] [--input paste|attachment|both] [--expect ID,ID] [--message 执行附件] [--app-id ID]';
const siblingRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultRepo = [siblingRepo, process.cwd()]
  .find(base => existsSync(join(base, 'src/cloud/chat-planner.ts')));

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    repo: { type: 'string' },
    platform: { type: 'string', default: 'both' }, expect: { type: 'string' },
    input: { type: 'string', default: 'both' },
    message: { type: 'string', default: '执行附件' }, 'app-id': { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) return console.log([
    usage,
    '默认按 iOS、Android 验证粘贴原文和上传附件，将两种入口的可执行草稿逐步比对。',
    '现场选路用 --message "执行附件，路线由你现场决定"，原件首行写「执行以下用例，路线由你现场决定。」。',
    '本地内存预检使用模拟的已选设备，仅验证草稿就绪。返回码 0 表示所选平台和入口全部通过。',
  ].join('\n'));
  const [file] = positionals;
  if (positionals.length !== 1 || !['.md','.markdown'].includes(extname(file).toLowerCase())
    || !['ios','android','both'].includes(values.platform) || !['paste','attachment','both'].includes(values.input)) throw new Error(usage);
  if (!['执行附件','执行附件，路线由你现场决定'].includes(values.message))
    throw new Error('本工具按新对话的执行入口校验。可用发送语为「执行附件」或「执行附件，路线由你现场决定」。');

  if (!values.repo && !defaultRepo) throw new Error('请用 --repo 指定已安装依赖的 Harness 本地仓库。');
  const repo = resolve(values.repo || defaultRepo);
  const require = createRequire(join(repo, 'package.json'));
  const { register } = await import(pathToFileURL(require.resolve('tsx/esm/api')));
  register({ tsconfig: join(repo, 'tsconfig.json') });
  delete process.env.HARNESS_PLANNER_MODEL;
  delete process.env.HARNESS_VISION_MODEL;
  delete process.env.HARNESS_UTILITY_MODEL;
  globalThis.fetch = () => Promise.reject(new Error('离线预检不发网络请求'));
  const load = name => import(pathToFileURL(join(repo, 'src', name + '.ts')));
  const [{ HarnessChat, chatRequestSchema }, { HarnessStore }, docs, protocol, links, materials] = await Promise.all([
    load('cloud/chat'), load('cloud/store'), load('cloud/chat-case-document'),
    load('shared/protocol'), load('cloud/chat-links'), load('cloud/chat-materials'),
  ]);
  const bytes = await readFile(file);
  const upload = { name: basename(file), mimeType: 'text/markdown', content: bytes.toString('base64') };
  const inputs = values.input === 'both' ? ['paste','attachment'] : [values.input];
  const delegated = values.message === '执行附件，路线由你现场决定';
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const pastedText = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (docs.isChatCaseDocument(pastedText)) throw new Error('请预检普通 Markdown 原稿。已签名草稿需由签发它的 Harness 验证。');
  if (delegated && inputs.includes('paste') && pastedText.split(/\r?\n/, 1)[0] !== '执行以下用例，路线由你现场决定。')
    throw new Error('现场选路用例首行应为「执行以下用例，路线由你现场决定。」以便复制全文直接执行。');
  // Older versions extract URLs from the entire pasted message. Current
  // versions do so only for the operator instruction outside a case document.
  const linkInput = materials.pastedCaseDocument?.(pastedText)?.instruction ?? pastedText;
  if (inputs.includes('paste') && links.redactChatLinks(linkInput) !== linkInput.trim())
    throw new Error('粘贴正文含外部链接，在线入口会读取链接。离线双入口预检需将出处写为仓库路径与 commit，或仅用 --input attachment 验证上传。');
  const headingIds = [...pastedText.matchAll(/^##[ \t]+([^\s]+)[ \t]+·[ \t]+\S/gm)].map(m => m[1]);
  const expected = values.expect?.split(',').map(v => v.trim()) ?? headingIds;
  if (!expected.length || new Set(expected).size !== expected.length || expected.some(v => !v))
    throw new Error('请使用独立编号的二级标题，或通过 --expect 指定预期用例编号。');
  const show = loc => docs.locatorDisplayText(loc) ?? loc.value;
  console.log('Harness ' + execFileSync('git', ['-C',repo,'rev-parse','HEAD'], { encoding: 'utf8' }).trim());
  for (const platform of values.platform === 'both' ? ['ios','android'] : [values.platform]) {
    const appId = protocol.appIdSchema.parse(values['app-id'] || process.env[platform === 'ios' ? 'HARNESS_IOS_APP_ID' : 'HARNESS_ANDROID_APP_ID'] || protocol.defaultAppIds[platform]);
    const appEnv = platform === 'ios' ? 'HARNESS_IOS_APP_ID' : 'HARNESS_ANDROID_APP_ID';
    process.env[appEnv] = appId;
    let expectedBehavior;
    for (const input of inputs) {
      const store = new HarnessStore(':memory:');
      const key = randomBytes(24).toString('hex');
      let dispatchAttempt = false;
      const chat = new HarnessChat(':memory:', store, async () => {
        dispatchAttempt = true;
        throw new Error('预检禁止派单');
      }, key);
      const deviceId = 'a'.repeat(64);
      try {
        store.heartbeat('local-preflight', [{ id: deviceId, hardwareHash: deviceId, connectionId: 'preflight',
          platform, model: '预检设备', connection: 'connected', readiness: 'ready' }]);
        const payload = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(),
          deviceId, text: input === 'paste' ? pastedText : values.message,
          attachments: input === 'paste' ? [] : [upload] });
        chat.accept(payload);
        let reply;
        const deadline = Date.now() + 10000;
        do {
          reply = chat.read(payload.conversationId).messages.at(-1);
          if (reply?.status !== 'planning') break;
          await delay(10);
        } while (Date.now() < deadline);
        const draft = reply?.document && docs.readChatCaseDocument(reply.document, key);
        console.log(platform + ' ' + input + ' ' + appId + ' · ' + (reply?.reply || '未收到回复'));
        if (dispatchAttempt || store.listBatches().length) throw new Error('预检出现派单请求。');
        if (!draft || draft.platform !== platform || draft.appId !== appId)
          throw new Error('未获得指定平台与应用的有效签名草稿。');
        const cases = draft.cases;
        const actual = cases.map(c => c.caseId);
        let ok = reply.canRunDocument && isDeepStrictEqual(actual, expected);
        const readyLines = reply.document.match(/^- 执行就绪 · 可确认执行$/gm) ?? [];
        if (readyLines.length !== cases.length) {
          ok = false;
          console.error('用例就绪标记 ' + readyLines.length + '/' + cases.length);
        }
        if (!isDeepStrictEqual(actual, expected))
          console.error('预期编号 ' + expected.join(', ') + '，实际 ' + actual.join(', '));
        if (delegated && (cases.length !== 1 || !cases[0].recovery?.discoverNavigation)) {
          ok = false;
          console.error('发送语委派现场选路，草稿没有为该用例启用选路。');
        }
        for (const c of cases) {
          console.log('  ' + c.caseId + ' ' + c.title + ' · ' + c.steps.length + ' 步');
          if (c.recovery?.discoverNavigation) console.log('    Runner 现场选路 · ' + (c.recovery.navigationStepIds?.join(', ') || '可选路的只读步骤'));
          if (c.beforeRunIssue || !c.steps.length) {
            ok = false;
            console.error('  无法直接执行 ' + (c.beforeRunIssue || '零步骤'));
          }
          for (const s of c.steps) {
            const detail = [show(s.target), s.expectedText, s.after && '随后检查 ' + show(s.after),
              s.action === 'handoff' && s.prompt + ' / ' + s.completionDescription + (s.verifyAction ? ' / 核实本次操作' : ' / 核实状态'),
              s.action === 'branch' && '或 ' + show(s.alternative) + ' / 两条路径步数 ' + s.firstSteps + '、' + s.secondSteps];
            console.log('    ' + s.id + ' ' + s.action + ' ' + detail.filter(Boolean).join(' · '));
          }
        }
        // Only provenance may differ between pasted text and file:line.
        const behavior = cases.map(({ sourceText, businessContext, ...execution }) => ({
          ...execution, businessContext: businessContext && { ...businessContext, rules: businessContext.rules.map(r => r.text) },
        }));
        if (expectedBehavior && !isDeepStrictEqual(behavior, expectedBehavior))
          throw new Error('粘贴正文与上传附件的步骤、定位、结果或执行策略不同。');
        expectedBehavior = behavior;
        if (!ok) process.exitCode = 1;
        else console.log('  所有用例均可确认执行，签名草稿已回读。');
      } catch (error) {
        console.error(platform + ' ' + input + ' · ' + error.message);
        process.exitCode = 1;
      } finally {
        store.close();
      }
    }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
