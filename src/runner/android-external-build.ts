import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { androidAppInstalled, androidDeviceLocked, InstallConfirmationTimeout } from './preparation.js';

const exec = promisify(execFile);
const mebibyte = 1024 * 1024;
const apkLimit = 512 * mebibyte;
const digestPattern = /^[a-f0-9]{64}$/;
const oneDayMs = 24 * 60 * 60_000;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const redirectLimit = 4;
const v4Blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['168.63.129.16', 32], ['169.254.0.0', 16],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) v4Blocked.addSubnet(address, prefix);
const v6Allowed = new BlockList();
v6Allowed.addSubnet('2000::', 3, 'ipv6');
v6Allowed.addSubnet('fc00::', 7, 'ipv6');
const v6Blocked = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  v6Blocked.addSubnet(address, prefix, 'ipv6');
}
v6Blocked.addAddress('fd00:ec2::254', 'ipv6');
v6Blocked.addAddress('fd20:ce::254', 'ipv6');

export interface ExternalAndroidBuildConfig {
  installMode: 'android_oss';
  ossUrl: string;
  fileHash: string;
  expectedVersion: string;
  delivery: 'runner' | 'phone';
  installTimeoutMs?: number;
  clearData?: boolean;
}

interface ExternalAndroidBuildOptions {
  config: ExternalAndroidBuildConfig;
  appId: string;
  stateDir: string;
  signal: AbortSignal;
  canInstall: boolean;
  waitDeadline?: number;
  recordWaitDeadline?: (deadline: number) => void;
  recordInstallMutation?: () => void;
  target: () => Promise<string>;
  authorizeInstall: () => Promise<void>;
  report: (detail: string) => void;
}

class ExternalBuildError extends Error {}
class InterruptedArtifactTransfer extends ExternalBuildError {}

const incompleteDownload = 'OSS APK 下载尚未完成。请重试以继续下载。';
const transientNetworkErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE']);

function rethrowNetworkError(error: unknown): never {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && transientNetworkErrors.has(error.code)) {
    throw new InterruptedArtifactTransfer(incompleteDownload);
  }
  throw error;
}

function cacheCapacity() {
  const configured = process.env.HARNESS_ANDROID_OSS_CACHE_MIB ?? '1024';
  const mib = Number(configured);
  if (!/^\d+$/.test(configured) || mib < 512 || mib > 16_384) {
    throw new ExternalBuildError('HARNESS_ANDROID_OSS_CACHE_MIB 必须是 512 到 16384 之间的整数，单位为 MiB。');
  }
  return mib * mebibyte;
}

function allowedAddress(address: string, family = isIP(address)) {
  return family === 4 ? !v4Blocked.check(address)
    : family === 6 && v6Allowed.check(address, 'ipv6') && !v6Blocked.check(address, 'ipv6');
}

function artifactUrl(raw: string, base?: URL): URL {
  const url = URL.parse(raw, base);
  const allowed = process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS?.split(',').map((value) => URL.parse(value.trim())) ?? [];
  const host = url?.hostname.replace(/^\[|\]$/g, '') ?? '';
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash
    || /(?:\.|^)localhost\.?$/i.test(host) || (isIP(host) && !allowedAddress(host))
    || !allowed.some((origin) => origin?.origin === url.origin && origin.pathname === '/' && !origin.search && !origin.hash && !origin.username && !origin.password)) {
    throw new ExternalBuildError('OSS 地址不在 Mac 执行器允许的 HTTPS 域名中。请检查任务链接和 HARNESS_ANDROID_OSS_ALLOWED_ORIGINS。');
  }
  return url;
}

interface ArtifactResponse {
  status: number;
  location?: string;
  contentLength?: string;
  contentRange?: string;
  etag?: string;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}

interface RangeRequest { offset: number; etag: string }

function getArtifact(url: URL, signal: AbortSignal, range?: RangeRequest): Promise<ArtifactResponse> {
  return new Promise((resolve, reject) => {
    const request = get(url, {
      signal, agent: false, headers: {
        'Accept-Encoding': 'identity',
        ...(range ? { Range: `bytes=${range.offset}-`, 'If-Match': range.etag } : {}),
      },
      lookup(host, options, callback) {
        lookup(host, { ...options, all: true }, (error, answers) => {
          if (error) return callback(error, '');
          const addresses = answers.filter(({ address, family }) => allowedAddress(address, family));
          const [first] = addresses;
          if (!first) return callback(new ExternalBuildError('OSS 域名没有可用的网络地址。请检查服务 DNS 配置。'), '');
          if (options.all) return callback(null, addresses);
          callback(null, first.address, first.family);
        });
      },
    }, (response) => resolve({
      status: response.statusCode ?? 0, location: response.headers.location, contentLength: response.headers['content-length'],
      contentRange: response.headers['content-range'], etag: response.headers.etag, body: response,
      close: () => { response.destroy(); },
    }));
    request.on('error', reject);
  });
}

async function verifyManifest(path: string, appId: string, version: string, signal: AbortSignal) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Library', 'Android', 'sdk');
  const buildTools = join(sdk, 'build-tools');
  const versions = (await readdir(buildTools).catch(() => [] as string[])).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const candidate of versions) {
    const aapt2 = join(buildTools, candidate, 'aapt2');
    try { await access(aapt2, constants.X_OK); } catch { continue; }
    const { stdout } = await exec(aapt2, ['dump', 'badging', path], {
      encoding: 'utf8', signal, timeout: 12_000, maxBuffer: 2 * 1024 * 1024,
    }).catch(() => {
      signal.throwIfAborted();
      throw new ExternalBuildError('无法读取 OSS APK 的清单。请提供可单独安装的 Android APK。');
    });
    const manifest = stdout.split(/\r?\n/).find((line) => line.startsWith('package: '));
    if (manifest?.match(/\bname='([^']+)'/)?.[1] !== appId) throw new ExternalBuildError('OSS APK 的包名与任务配置的应用不符。');
    if (manifest.match(/\bversionName='([^']*)'/)?.[1] !== version) throw new ExternalBuildError('OSS APK 的版本名与任务配置不符。');
    return;
  }
  throw new ExternalBuildError('Mac 执行器找不到 aapt2。请检查 Android SDK Build-Tools 和 ANDROID_HOME 配置。');
}

async function installedMatches(transport: string, appId: string, config: ExternalAndroidBuildConfig, signal: AbortSignal) {
  if (!await androidAppInstalled(transport, appId, signal, '-t')) return false;
  const options = { encoding: 'utf8' as const, signal, timeout: 15_000, maxBuffer: 1024 * 1024 };
  const manifest = await exec('adb', ['-t', transport, 'shell', 'dumpsys', 'package', appId], options);
  const versions = [...manifest.stdout.matchAll(/^[ \t]*versionName=([^\r\n]*)/gm)].map((match) => match[1]);
  if (!versions.includes(config.expectedVersion)) return false;
  const { stdout } = await exec('adb', ['-t', transport, 'shell', 'pm', 'path', appId], options);
  const path = stdout.trim().match(/^package:(\/[A-Za-z0-9_./+=@:%~-]+\.apk)$/)?.[1];
  if (!path) return false; // A split installation cannot match one standalone APK.
  const hash = await exec('adb', ['-t', transport, 'shell', 'sha256sum', path], options);
  return hash.stdout.match(/^([a-f0-9]{64})\s/)?.[1] === config.fileHash;
}

async function cachedHash(path: string, signal: AbortSignal): Promise<string | undefined> {
  const metadata = await stat(path).catch(() => undefined);
  if (!metadata?.isFile() || metadata.size <= 0 || metadata.size > apkLimit) return undefined;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

const strongEtag = /^"[!#-~]{1,240}"$/;

interface PartialDownload { resource: string; rangeResource?: string; etag: string; total: number; size: number }

function artifactResource(url: URL) {
  return createHash('sha256').update(url.origin + url.pathname).digest('hex');
}

async function followArtifactRedirects(request: typeof getArtifact, initial: URL, signal: AbortSignal, partial?: PartialDownload) {
  const visited = new Set<string>();
  let url = initial;
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted();
    if (visited.has(url.href)) throw new ExternalBuildError('OSS 下载链接出现跳转循环。请检查源站下载配置。');
    visited.add(url.href);
    const resource = artifactResource(url);
    const range = partial && resource === (partial.rangeResource ?? partial.resource)
      ? { offset: partial.size, etag: partial.etag } : undefined;
    const response = await request(url, signal, range).catch(rethrowNetworkError);
    if (!redirectStatuses.has(response.status)) return { response, resource };
    response.close();
    if (redirects >= redirectLimit) throw new ExternalBuildError(`OSS 下载链接跳转超过 ${redirectLimit} 次。请检查源站下载配置。`);
    if (!response.location?.trim() || /[\\\x00-\x1f\x7f]/.test(response.location)) {
      throw new ExternalBuildError('OSS 返回了无效的跳转地址。请检查 APK 下载链接。');
    }
    url = artifactUrl(response.location, url);
  }
}

async function readPartial(path: string, metadata: string, resource: string): Promise<PartialDownload | undefined> {
  const file = await stat(path).catch(() => undefined);
  const info = await stat(metadata).catch(() => undefined);
  if (!file?.isFile() || file.size <= 0 || Date.now() - file.mtimeMs > oneDayMs || !info?.isFile() || info.size > 1_024) return;
  try {
    const record: PartialDownload = JSON.parse(await readFile(metadata, 'utf8'));
    if (record.resource === resource && (record.rangeResource === undefined || digestPattern.test(record.rangeResource))
      && strongEtag.test(record.etag) && Number.isSafeInteger(record.total)
      && file.size <= record.total && record.total <= apkLimit) return { ...record, size: file.size };
  } catch { /* Invalid cache metadata is ignored. */ }
}

async function discardPartial(path: string, metadata: string) {
  await Promise.all([rm(path, { force: true }), rm(metadata, { force: true })]);
}

async function downloadArtifact(
  request: typeof getArtifact, url: URL, path: string, metadata: string, fileHash: string,
  signal: AbortSignal, reserve: (bytes: number) => Promise<void>, automaticRetry = false,
) {
  // Signed query parameters can change after an expired link. Match partials on an opaque origin/path key and a strong ETag.
  const resource = artifactResource(url);
  let partial = await readPartial(path, metadata, resource);
  if (partial && partial.size === partial.total) {
    if (await cachedHash(path, signal) === fileHash) return;
    partial = undefined;
  }
  if (automaticRetry && !partial) throw new InterruptedArtifactTransfer(incompleteDownload);
  if (!partial) await discardPartial(path, metadata);

  let response: ArtifactResponse | undefined;
  let rangeResource: string;
  let keepPartial = Boolean(partial);
  const tooLarge = 'OSS APK 超过 512 MiB。请使用较小的单文件 APK。';
  try {
    ({ response, resource: rangeResource } = await followArtifactRedirects(request, url, signal, partial));
    const matchingPartial = partial && rangeResource === (partial.rangeResource ?? partial.resource) ? partial : undefined;
    let append = matchingPartial && response.status === 206 && response.etag === matchingPartial.etag
      && response.contentRange === `bytes ${matchingPartial.size}-${matchingPartial.total - 1}/${matchingPartial.total}`;
    if (!automaticRetry && matchingPartial && !append && [206, 400, 401, 403, 412, 416].includes(response.status)) {
      // Some presigned links forbid Range. Retry a full GET once before asking for a new link.
      response.close();
      ({ response, resource: rangeResource } = await followArtifactRedirects(request, url, signal));
      append = false;
    }
    if (!append && response.status !== 200) {
      if (response.status === 401 || response.status === 403) throw new ExternalBuildError('OSS 链接已过期或无下载权限。请换用可下载的链接，再发起任务。');
      if (response.status >= 300 && response.status < 400) throw new ExternalBuildError('OSS 链接需要跳转。请使用允许域名上可直接下载 APK 的链接。');
      if ([502, 503, 504].includes(response.status)) throw new InterruptedArtifactTransfer(incompleteDownload);
      if (automaticRetry && response.status === 206) throw new ExternalBuildError('OSS 续传范围或 ETag 与已保存的分片不符。请确认链接指向同一 APK。');
      throw new ExternalBuildError('OSS 未返回 APK 文件。请检查任务中的下载链接，再发起任务。');
    }
    const contentLength = Number(response.contentLength);
    if (contentLength > apkLimit) throw new ExternalBuildError(tooLarge);
    const total = append && partial ? partial.total : Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : undefined;
    let size = append && partial ? partial.size : 0;
    if (!append) await discardPartial(path, metadata);
    await reserve(total ?? apkLimit);
    if (!append) {
      keepPartial = Boolean(total && response.etag && strongEtag.test(response.etag));
      if (keepPartial) await writeFile(metadata, JSON.stringify({ resource, rangeResource, etag: response.etag, total }), { mode: 0o600, flush: true });
    }
    const body = response.body;
    async function* chunks() {
      try {
        for await (const bytes of body) {
          size += bytes.byteLength;
          if (size > apkLimit || (total !== undefined && size > total)) {
            keepPartial = false;
            throw new ExternalBuildError(size > apkLimit ? tooLarge : 'OSS 返回的数据长度与预期不符。请检查链接后重试。');
          }
          yield bytes;
        }
      } catch (error) {
        rethrowNetworkError(error);
      }
    }
    await pipeline(chunks(), createWriteStream(path, { mode: 0o600, flags: append ? 'a' : 'wx' }), { signal });
    if (total !== undefined && size !== total) throw new InterruptedArtifactTransfer(incompleteDownload);
    if (await cachedHash(path, signal) !== fileHash) {
      keepPartial = false;
      throw new ExternalBuildError('OSS APK 的 SHA-256 校验不通过。请确认链接与校验值对应同一文件。');
    }
  } catch (error) {
    if (!keepPartial) await discardPartial(path, metadata);
    signal.throwIfAborted();
    if (error instanceof ExternalBuildError) throw error;
    throw new ExternalBuildError('Mac 无法完成 OSS 下载。请检查到 OSS 的网络连接和链接有效期，再发起任务。');
  } finally {
    response?.close();
  }
}

async function pruneCache(cache: string, fileHash: string, capacity: number, reserved = 0) {
  const files: Array<{ path: string; size: number; modified: number; partial: boolean }> = [];
  const now = Date.now();
  let current = 0;
  const names = new Set((await readdir(cache, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name));
  for (const name of names) {
    if (/^[a-f0-9]{64}\.partial\.json$/.test(name)) {
      if (!names.has(name.replace(/\.json$/, '.apk'))) await rm(join(cache, name), { force: true });
      continue;
    }
    const artifact = /^([a-f0-9]{64})(\.partial)?\.apk$/.exec(name);
    if (!artifact) continue;
    const path = join(cache, name);
    const info = await stat(path).catch(() => undefined);
    if (!info) continue;
    if (artifact[1] === fileHash) current += info.size;
    else files.push({ path, size: info.size, modified: info.mtimeMs, partial: Boolean(artifact[2]) });
  }
  // A saved prefix and the bytes that will be appended belong to one reservation.
  let size = Math.max(current, reserved);
  for (const file of files.sort((a, b) => b.modified - a.modified)) {
    if (size + file.size > capacity || now - file.modified > (file.partial ? 1 : 7) * oneDayMs) {
      if (file.partial) await discardPartial(file.path, file.path.replace(/\.apk$/, '.json'));
      else await rm(file.path, { force: true });
    } else {
      size += file.size;
    }
  }
}

async function cacheBuild(options: ExternalAndroidBuildOptions, url: URL, request: typeof getArtifact): Promise<string> {
  const { config, appId, stateDir, report, signal } = options;
  const capacity = cacheCapacity();
  const cache = join(stateDir, 'external-android');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const path = join(cache, `${config.fileHash}.apk`);
  const partial = join(cache, `${config.fileHash}.partial.apk`);
  const metadata = join(cache, `${config.fileHash}.partial.json`);
  const prune = (reserved = 0) => pruneCache(cache, config.fileHash, capacity, reserved);
  try {
    if (await cachedHash(path, signal) === config.fileHash) {
      await verifyManifest(path, appId, config.expectedVersion, signal);
      await discardPartial(partial, metadata);
      const now = new Date();
      await utimes(path, now, now);
      return path;
    }
    await rm(path, { force: true });
    report('正在从 OSS 下载并校验本任务的安卓 APK。');
    const deadline = AbortSignal.timeout(180_000);
    const transfer = AbortSignal.any([signal, deadline]);
    try {
      try {
        await downloadArtifact(request, url, partial, metadata, config.fileHash, transfer, prune);
      } catch (error) {
        if (!(error instanceof InterruptedArtifactTransfer)) throw error;
        transfer.throwIfAborted();
        const saved = await readPartial(partial, metadata, artifactResource(url));
        if (!saved || saved.size >= saved.total) throw error;
        transfer.throwIfAborted();
        report('OSS 下载连接中断，正在续传已保存的 APK 分片。');
        await downloadArtifact(request, url, partial, metadata, config.fileHash, transfer, prune, true);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new ExternalBuildError('等待 OSS APK 下载超时。请检查到 OSS 的网络连接，再发起任务。');
      throw error;
    }
    try {
      await verifyManifest(partial, appId, config.expectedVersion, signal);
      await rename(partial, path);
      return path;
    } finally {
      await discardPartial(partial, metadata);
    }
  } finally {
    await prune();
  }
}

async function installRunnerBuild(transport: string, path: string, appId: string, signal: AbortSignal, timeout: number) {
  const deadline = AbortSignal.timeout(timeout);
  try {
    await exec('adb', ['-t', transport, 'install', '--no-incremental', '-r', '--pkg', appId, path], {
      encoding: 'utf8', signal: AbortSignal.any([signal, deadline]), maxBuffer: 32_768,
    });
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new ExternalBuildError('等待安卓安装超时。请解锁并保持亮屏，按手机提示确认安装后再重试。');
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    const reason = `${stdout ?? ''}\n${stderr ?? ''}`.match(/\bINSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]+\b/)?.[0];
    if (reason === 'INSTALL_FAILED_VERSION_DOWNGRADE') throw new ExternalBuildError('手机上的应用版本更新。请指定版本号不低于现有版本的 APK。');
    if (reason === 'INSTALL_FAILED_UPDATE_INCOMPATIBLE') throw new ExternalBuildError('OSS APK 签名与已安装应用不一致。请选用相同签名的构建。');
    if (reason === 'INSTALL_FAILED_USER_RESTRICTED' || reason === 'INSTALL_FAILED_ABORTED' || reason === 'INSTALL_FAILED_VERIFICATION_FAILURE') {
      throw new ExternalBuildError(`手机未允许安装（${reason}）。请检查开发者选项的安装权限，并在重试时确认手机提示。`);
    }
    throw new ExternalBuildError(`OSS APK 安装失败${reason ? `（${reason}）` : ''}。请确认手机已解锁并保持连接。`);
  }
}

function shellArgument(value: string) { return `'${value.replaceAll("'", "'\"'\"'")}'`; }

export async function ensureExternalAndroidBuild(options: ExternalAndroidBuildOptions, request = getArtifact): Promise<void> {
  const { appId, config, signal, canInstall, target, authorizeInstall, report } = options;
  const waitDeadline = config.delivery === 'phone' ? options.waitDeadline : undefined;
  if (!digestPattern.test(config.fileHash)) throw new ExternalBuildError('任务中的 OSS APK 校验值不是有效的 SHA-256。');
  if (config.delivery === 'phone' && config.clearData) throw new ExternalBuildError('手机确认安装模式不支持清除应用数据。');
  const transport = await target();
  const bind = async () => {
    signal.throwIfAborted();
    if (await target() !== transport) throw new ExternalBuildError('安卓手机的 ADB 连接已变更。请确认设备连接后重新发起任务。');
  };
  const authorizeMutation = async () => {
    await authorizeInstall();
    await bind();
  };
  const alreadyInstalled = waitDeadline === undefined && await installedMatches(transport, appId, config, signal);
  if (!canInstall && waitDeadline === undefined && !alreadyInstalled) {
    throw new ExternalBuildError('手机上的 APK 与本任务要求的构建不一致。请确认目标构建后重新发起任务。');
  }
  if ((canInstall || waitDeadline !== undefined) && !alreadyInstalled) {
    const url = waitDeadline === undefined ? artifactUrl(config.ossUrl) : undefined;
    const timeout = config.installTimeoutMs ?? (config.delivery === 'phone' ? 600_000 : 120_000);
    const path = config.delivery === 'runner' && url ? await cacheBuild(options, url, request) : undefined;
    if (url) {
      await bind();
      if (await androidDeviceLocked(transport, signal, '-t') !== false) {
        throw new ExternalBuildError('请解锁安卓手机并保持亮屏，再重试 OSS APK 安装。');
      }
      await authorizeMutation();
    }
    if (path) {
      report('正在安装已校验的 OSS APK。如手机弹出安装确认，请按提示操作。');
      options.recordInstallMutation?.();
      try {
        await installRunnerBuild(transport, path, appId, signal, timeout);
      } catch (error) {
        await bind();
        throw error;
      }
      await bind();
      if (!await installedMatches(transport, appId, config, signal)) throw new ExternalBuildError('安装后手机上的 APK 版本或 SHA-256 与任务配置不符。');
    } else {
      const timeoutMessage = '等待手机确认安装超时，尚未核验到指定 APK。请在手机上完成安装后重试。';
      const deadlineAt = waitDeadline ?? Date.now() + timeout;
      const remaining = deadlineAt - Date.now();
      signal.throwIfAborted();
      if (remaining <= 0) throw new InstallConfirmationTimeout(timeoutMessage);
      const deadline = AbortSignal.timeout(remaining);
      const confirmation = AbortSignal.any([signal, deadline]);
      if (url) options.recordWaitDeadline?.(deadlineAt);
      let waitingForConfirmation = waitDeadline !== undefined;
      try {
        if (waitDeadline !== undefined && await installedMatches(transport, appId, config, confirmation)) return;
        if (url) {
          report('正在安卓手机上打开 APK 下载链接。');
          const command = `am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d ${shellArgument(url.href)}`;
          const { stdout, stderr } = await exec('adb', ['-t', transport, 'shell', command], {
            encoding: 'utf8', signal: confirmation, timeout: 15_000, maxBuffer: 32_768,
          });
          if (!/^Status: ok\s*$/m.test(stdout) || /(?:^|\n)Error:/m.test(`${stdout}\n${stderr}`)) {
            throw new ExternalBuildError('未能在安卓手机打开下载链接。请检查手机浏览器和调试连接，再重试。');
          }
          waitingForConfirmation = true;
          report('已在手机打开下载链接。请在安卓手机上下载 APK，并按系统提示确认安装。');
        } else {
          report('正在继续等待安卓手机确认安装。请在手机上下载 APK 并按系统提示确认。');
        }
        while (true) {
          confirmation.throwIfAborted();
          await bind();
          if (await installedMatches(transport, appId, config, confirmation)) break;
          await wait(2_000, undefined, { signal: confirmation });
        }
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted) {
          if (waitingForConfirmation) throw new InstallConfirmationTimeout(timeoutMessage);
          throw new ExternalBuildError(timeoutMessage);
        }
        if (error instanceof ExternalBuildError) throw error;
        await bind();
        throw new ExternalBuildError('无法验证手机上的 OSS APK 安装。请检查手机浏览器、调试连接和安装提示，再重试。');
      }
    }
  }
  if (canInstall && config.clearData) {
    await bind();
    if (!await installedMatches(transport, appId, config, signal)) throw new ExternalBuildError('清除数据前应用构建发生变化。请确认 APK 后重新发起任务。');
    await authorizeMutation();
    report('正在清除本任务指定应用的本机数据。');
    const { stdout } = await exec('adb', ['-t', transport, 'shell', 'pm', 'clear', appId], {
      encoding: 'utf8', signal, timeout: 15_000, maxBuffer: 32_768,
    });
    if (stdout.trim() !== 'Success') throw new ExternalBuildError('安卓手机未确认清除应用数据。请检查连接后重试。');
    await bind();
  }
}
