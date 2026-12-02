import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { androidAppInstalled, androidDeviceLocked } from './preparation.js';

const exec = promisify(execFile);
const apkLimit = 512 * 1024 * 1024;
const tooLarge = '任务 APK 超过 512 MiB。请重新上传较小的单文件 APK，再发起任务。';

class TaskApkError extends Error {}

async function apkPackage(path: string, signal: AbortSignal) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Library', 'Android', 'sdk');
  const buildTools = join(sdk, 'build-tools');
  const versions = await readdir(buildTools).catch(() => [] as string[]);
  for (const version of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    const aapt2 = join(buildTools, version, 'aapt2');
    try { await access(aapt2, constants.X_OK); } catch { continue; }
    try {
      const { stdout } = await exec(aapt2, ['dump', 'packagename', path], {
        encoding: 'utf8', signal, timeout: 10_000, maxBuffer: 32_768,
      });
      return stdout.trim();
    } catch {
      signal.throwIfAborted();
      throw new TaskApkError('无法读取任务 APK 的包名。请确认上传的是可单独安装的 Android APK。');
    }
  }
  throw new TaskApkError('Mac 执行器找不到 aapt2。请确认 Android SDK Build-Tools 和 ANDROID_HOME 配置。');
}

async function downloadApk(download: (signal: AbortSignal) => Promise<Response>, path: string, apkId: string, signal: AbortSignal) {
  const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    const response = await download(downloadSignal);
    const body = response.body;
    if (!body) throw new TaskApkError('任务 APK 下载没有返回文件。请重新上传 APK，再发起任务。');
    if (Number(response.headers.get('content-length')) > apkLimit) {
      await body.cancel().catch(() => undefined);
      throw new TaskApkError(tooLarge);
    }
    const reader = body.getReader();
    async function* measuredChunks() {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return;
          bytes += value.byteLength;
          if (bytes > apkLimit) throw new TaskApkError(tooLarge);
          hash.update(value);
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
    await pipeline(measuredChunks(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: downloadSignal });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TaskApkError) throw error;
    throw new TaskApkError('任务 APK 下载失败。请检查执行器到后台的网络，确认任务关联的 APK 可用，再重试。');
  }
  if (!bytes || hash.digest('hex') !== apkId) {
    throw new TaskApkError('任务 APK 的 SHA-256 校验失败。请重新上传正确的 APK，再发起任务。');
  }
}

async function installedApkMatches(transport: string, appId: string, apkId: string, signal: AbortSignal) {
  if (!(await androidAppInstalled(transport, appId, signal, '-t'))) return false;
  const options = { encoding: 'utf8' as const, signal, timeout: 15_000, maxBuffer: 32_768 };
  const { stdout } = await exec('adb', ['-t', transport, 'shell', 'pm', 'path', appId], options);
  const paths = stdout.trim().split(/\r?\n/);
  // A task APK is a standalone build. A split installation cannot match it.
  if (paths.length > 1 && paths.every((line) => line.startsWith('package:'))) return false;
  const path = paths[0]?.match(/^package:(\/[A-Za-z0-9_./+=@:%~-]+\.apk)$/)?.[1];
  if (!path) throw new TaskApkError('无法核对手机已安装的花火 APK。请确认调试连接和应用安装状态，再重试任务。');
  const result = await exec('adb', ['-t', transport, 'shell', 'sha256sum', path], options);
  const digest = result.stdout.match(/^([a-f0-9]{64})\s/)?.[1];
  if (!digest) throw new TaskApkError('无法读取手机已安装 APK 的 SHA-256。请确认调试连接，再重试任务。');
  return digest === apkId;
}

interface TaskApkOptions {
  appId: string;
  apkId: string;
  signal: AbortSignal;
  canInstall: boolean;
  target: () => Promise<string>;
  authorizeInstall: () => Promise<void>;
  download: (signal: AbortSignal) => Promise<Response>;
  report: (detail: string) => void;
}

export async function prepareAndroidTaskApk({ appId, apkId, signal, canInstall, target, authorizeInstall, download, report }: TaskApkOptions) {
  const transport = await target();
  if (await installedApkMatches(transport, appId, apkId, signal)) return;
  if (!canInstall) throw new TaskApkError('手机当前的花火 APK 与中断任务要求的版本不一致。请用同一 APK 重新发起任务。');

  report('正在下载并校验本任务的花火 APK。');
  const folder = await mkdtemp(join(tmpdir(), 'huahuo-task-apk-'));
  try {
    const path = join(folder, 'task.apk');
    await downloadApk(download, path, apkId, signal);
    if (await apkPackage(path, signal) !== appId) {
      throw new TaskApkError(`任务 APK 的包名与已配置的花火应用（${appId}）不符。请重新上传正确的 APK。`);
    }
    const locked = await androidDeviceLocked(transport, signal, '-t');
    if (locked !== false) throw new TaskApkError('请解锁安卓手机并保持亮屏，然后重试任务安装花火 APK。');
    await authorizeInstall();
    await target();
    report('正在安装本任务的花火 APK。如手机弹出安装确认，请按提示操作。');
    const deadline = AbortSignal.timeout(120_000);
    try {
      await exec('adb', ['-t', transport, 'install', '--no-incremental', '-r', '--pkg', appId, path], {
        encoding: 'utf8', signal: AbortSignal.any([signal, deadline]), maxBuffer: 32_768,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new TaskApkError('等待安装任务 APK 超时。请解锁手机、保持亮屏，重试任务并及时确认手机提示。');
      const { stdout, stderr } = error as { stdout?: string; stderr?: string };
      const reason = `${stdout ?? ''}\n${stderr ?? ''}`.match(/\bINSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]+\b/)?.[0];
      if (reason === 'INSTALL_FAILED_ABORTED' || reason === 'INSTALL_FAILED_USER_RESTRICTED' || reason === 'INSTALL_FAILED_VERIFICATION_FAILURE') {
        throw new TaskApkError(`手机未允许安装任务 APK（${reason}）。请保持解锁，检查开发者选项的安装权限，重试任务并确认手机提示。`);
      }
      if (reason === 'INSTALL_FAILED_VERSION_DOWNGRADE') throw new TaskApkError('手机已装的花火版本更新。请选用版本号不低于现有版本的 APK，再发起任务。');
      if (reason === 'INSTALL_FAILED_UPDATE_INCOMPATIBLE') throw new TaskApkError('任务 APK 与手机已装花火的签名不一致。请上传使用相同签名的 APK，再发起任务。');
      if (!reason) await target();
      throw new TaskApkError(`任务 APK 安装失败${reason ? `（${reason}）` : ''}。请确认手机已解锁并保持连接，再重试任务。`);
    }
    await target();
    if (!(await installedApkMatches(transport, appId, apkId, signal))) {
      throw new TaskApkError('手机上的 APK 与本任务指定的 APK 校验值不一致。请确认安装提示已处理，再重试任务。');
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
