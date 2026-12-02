import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type ScreenPowerObservation = {
  screenState: 'on' | 'off' | 'unknown';
  lockState: 'locked' | 'unlocked' | 'unknown';
};
export type AndroidScreenShell = (args: string[], signal: AbortSignal) => Promise<string>;
export type AndroidAwakeOverride = { userId: string; original: number | null; applied: number };

const exec = promisify(execFile);
const awakeTimeoutMs = 60 * 60 * 1000;
const timeoutKey = 'screen_off_timeout';
const unknown: ScreenPowerObservation = { screenState: 'unknown', lockState: 'unknown' };
const numericUser = /^(?:0|[1-9]\d{0,8})$/;

/** The caller resolves the numeric transport and verifies its hardware identity. */
export function androidScreenShell(numericTransportId: string): AndroidScreenShell {
  if (!/^[1-9]\d*$/.test(numericTransportId)) throw new Error('无法绑定安卓手机的 ADB 传输。');
  return async (args, signal) => {
    const { stdout } = await exec('adb', ['-t', numericTransportId, 'shell', ...args], {
      encoding: 'utf8', signal, timeout: 4_000, maxBuffer: 262_144,
    });
    return stdout;
  };
}

async function optionalRead(command: AndroidScreenShell, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const output = await command(args, signal);
    signal.throwIfAborted();
    return output;
  } catch {
    signal.throwIfAborted();
    return '';
  }
}

function oneState(text: string, pattern: RegExp) {
  const values = new Set([...text.matchAll(pattern)].map((match) => match[1]));
  return values.size === 1 ? values.values().next().value : undefined;
}

export async function observeAndroidScreenPower(shell: AndroidScreenShell, signal: AbortSignal): Promise<ScreenPowerObservation> {
  const [power, trust, policy] = await Promise.all([
    optionalRead(shell, ['dumpsys', 'power'], signal),
    optionalRead(shell, ['dumpsys', 'trust'], signal),
    optionalRead(shell, ['dumpsys', 'window', 'policy'], signal),
  ]);
  const keyguard = /^[ \t]*KeyguardServiceDelegate:?[ \t]*\r?\n((?:[ \t]*\w+=.*\r?\n?)+)/m.exec(policy)?.[1] ?? '';
  const display = oneState(power, /^[ \t]*Display Power:[ \t]*state=([A-Z_]+)[ \t]*\r?$/gm)
    ?? oneState(power, /^[ \t]*mScreenState=([A-Z_]+)[ \t]*\r?$/gm)
    ?? oneState(keyguard, /^[ \t]*screenState=SCREEN_STATE_([A-Z_]+)[ \t]*\r?$/gm);
  const locked = oneState(trust, /\(current\):[ \t]*(?:\r?\n[ \t]+)?[^\r\n]*\bdeviceLocked=(0|1|false|true)\b/g);
  const showing = oneState(keyguard, /^[ \t]*showing=(true|false)[ \t]*\r?$/gm);
  return {
    screenState: display === 'ON' ? 'on' : display === 'OFF' ? 'off' : 'unknown',
    lockState: showing === 'true' || locked === '1' || locked === 'true' ? 'locked' : showing === 'false' ? 'unlocked' : 'unknown',
  };
}

async function coreDeviceCommand(args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await exec('xcrun', args, { encoding: 'utf8', signal, timeout: 6_500, maxBuffer: 32_768 });
  return stdout;
}

export async function observeIosScreenPower(
  udid: string, signal: AbortSignal, command = coreDeviceCommand,
): Promise<ScreenPowerObservation> {
  if (!/^[a-f0-9-]{23,64}$/i.test(udid)) return { ...unknown };
  const output = await optionalRead(command, [
    'devicectl', 'device', 'info', 'lockState', '--device', udid, '--quiet', '--timeout', '5', '--json-output', '-',
  ], signal);
  try {
    const { info, result } = JSON.parse(output);
    // A device without a passcode can still show its lock screen.
    if (info?.outcome === 'success' && result?.passcodeRequired === true) return { screenState: 'unknown', lockState: 'locked' };
  } catch { /* Unknown when CoreDevice provides no usable observation. */ }
  return { ...unknown };
}

async function currentUser(shell: AndroidScreenShell, signal: AbortSignal) {
  const userId = (await optionalRead(shell, ['am', 'get-current-user'], signal)).trim();
  if (!numericUser.test(userId)) throw new Error('无法确认安卓手机当前用户的亮屏设置。');
  return userId;
}

function timeoutCommand(userId: string, operation: 'get' | 'put' | 'delete', value?: number) {
  return ['settings', '--user', userId, operation, 'system', timeoutKey, ...(value === undefined ? [] : [String(value)])];
}

async function readTimeout(shell: AndroidScreenShell, userId: string, signal: AbortSignal) {
  const value = (await optionalRead(shell, timeoutCommand(userId, 'get'), signal)).trim();
  if (value === 'null') return null;
  if (/^-?\d{1,10}$/.test(value)) {
    const number = Number(value);
    if (number >= -2_147_483_648 && number <= 2_147_483_647) return number;
  }
  throw new Error('无法读取安卓手机的自动息屏时长。');
}

/** Save the returned values durably before applying the override. */
export async function prepareAndroidAwakeOverride(
  shell: AndroidScreenShell, signal: AbortSignal,
): Promise<AndroidAwakeOverride | undefined> {
  const userId = await currentUser(shell, signal);
  const original = await readTimeout(shell, userId, signal);
  if (original !== null && (original < 0 || original >= awakeTimeoutMs)) return undefined;
  return { userId, original, applied: awakeTimeoutMs };
}

function validateOverride({ userId, original, applied }: AndroidAwakeOverride) {
  if (!numericUser.test(userId) || applied !== awakeTimeoutMs
    || (original !== null && (!Number.isInteger(original) || original < 0 || original >= applied))) {
    throw new Error('无法确认安卓手机的临时亮屏设置。');
  }
}

export async function applyAndroidAwakeOverride(
  shell: AndroidScreenShell, change: AndroidAwakeOverride, signal: AbortSignal,
): Promise<boolean> {
  validateOverride(change);
  const { userId, original, applied } = change;
  if (await currentUser(shell, signal) !== userId) return false;
  const current = await readTimeout(shell, userId, signal);
  if (current === applied) return true;
  if (current !== original) return false;
  signal.throwIfAborted();
  await shell(timeoutCommand(userId, 'put', applied), signal);
  return await readTimeout(shell, userId, signal) === applied;
}

/** True when cleanup is complete, including a value independently restored or changed. */
export async function restoreAndroidAwakeOverride(
  shell: AndroidScreenShell, change: AndroidAwakeOverride, signal: AbortSignal,
): Promise<boolean> {
  validateOverride(change);
  const { userId, original, applied } = change;
  try {
    if (await readTimeout(shell, userId, signal) !== applied) return true;
    signal.throwIfAborted();
    await shell(original === null ? timeoutCommand(userId, 'delete') : timeoutCommand(userId, 'put', original), signal);
    return await readTimeout(shell, userId, signal) === original;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
