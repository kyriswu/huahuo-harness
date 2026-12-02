import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appIdSchema } from '../shared/protocol.js';
import { ApkUploadError } from './task-apk.js';

export interface AndroidManifest {
  appId: string;
  versionName: string;
  versionCode: number;
}
export interface AndroidBuild extends AndroidManifest {
  apkId: string;
  publishedAt: number;
}

export async function inspectAndroidBuild(path: string): Promise<AndroidManifest> {
  const tool = process.env.HARNESS_AAPT2_PATH || 'aapt2';
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(tool, ['dump', 'badging', path], {
      timeout: 30_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApkUploadError(503, '版本库未配置 Android 构建工具，请联系平台维护人。');
    throw new ApkUploadError(422, '无法读取 APK 清单，请上传完整的 Android APK。');
  }
  const header = stdout.split('\n').find(line => line.startsWith('package: ')) || '';
  const appId = /\bname='([^']+)'/.exec(header)?.[1];
  const versionName = /\bversionName='([^'\p{Cc}]{1,160})'/u.exec(header)?.[1];
  const code = /\bversionCode='([0-9]+)'/.exec(header)?.[1];
  const versionCode = Number(code);
  if (!appId || !appIdSchema.safeParse(appId).success || !versionName || !code || !Number.isSafeInteger(versionCode) ||
      /\bsplit='[^']+'/.test(header) || /^uses-split:/m.test(stdout)) {
    throw new ApkUploadError(422, '请上传可独立安装且包含版本名称和构建号的 APK。');
  }
  return { appId, versionName, versionCode };
}
