import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const captureTimeoutMs = 12_000;
const maxAdbOutputBytes = 2 * 1024 * 1024;
const interrupted = 'Android control hierarchy capture was cancelled or timed out.';

async function adb(transportId: string, args: string[], signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw new Error(interrupted);
  try {
    const { stdout } = await execute('adb', ['-s', transportId, ...args], {
      encoding: 'utf8', signal, maxBuffer: maxAdbOutputBytes, killSignal: 'SIGKILL',
    });
    return stdout;
  } catch {
    if (signal.aborted) throw new Error(interrupted);
    // A child-process error can include the raw package listing or hierarchy.
    throw new Error('ADB could not read the Android control hierarchy.');
  }
}

function hasForeground(listing: string, expectedAppId: string): boolean {
  const top = [...listing.matchAll(/^[ \t]*topResumedActivity[ \t]*[:=][ \t]*([^\r\n]*)$/gm)];
  const resumed = top.length ? top : [...listing.matchAll(
    /^[ \t]*(?:mResumedActivity|ResumedActivity)[ \t]*[:=][ \t]*([^\r\n]*)$/gm,
  )];
  return resumed.length > 0 && resumed.every(([, activity]) =>
    /^ActivityRecord\{\S+\s+u\d+\s+([^/\s}]+)\/.+\}$/.exec(activity.trimEnd())?.[1] === expectedAppId);
}

export async function captureAndroidHierarchy(
  transportId: string,
  expectedAppId: string,
  signal: AbortSignal,
): Promise<string> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(captureTimeoutMs)]);
  async function verifyForeground() {
    const activities = await adb(transportId, ['shell', 'dumpsys', 'activity', 'activities'], deadline);
    if (!hasForeground(activities, expectedAppId)) {
      throw new Error('Could not verify the expected Android app in the foreground.');
    }
  }

  await verifyForeground();
  const stdout = await adb(transportId, ['exec-out', 'uiautomator', 'dump', '--compressed', '/dev/stdout'], deadline);
  const hierarchy = stdout.trim()
    .replace(/UI hier(?:archy|chary) dumped to: \/dev\/stdout$/, '')
    .trimEnd()
    .replace(/^<\?xml\s+[^?]*\?>\s*/, '');
  if (!/^<hierarchy(?:\s|>)/.test(hierarchy) || !hierarchy.endsWith('</hierarchy>')) {
    throw new Error('Android returned an invalid control hierarchy.');
  }
  await verifyForeground();
  return hierarchy;
}
