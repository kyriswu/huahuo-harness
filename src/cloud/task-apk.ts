import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { apkObjects, maxApkBytes } from './apk-oss.js';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { open as openZip, type ZipFile } from 'yauzl';
import { apkIdSchema } from '../shared/protocol.js';

export class ApkUploadError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

function apkPath(directory: string, apkId: string) {
  return join(directory, `${apkIdSchema.parse(apkId)}.apk`);
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function validateApk(path: string) {
  try {
    const zip = await new Promise<ZipFile>((resolve, reject) => {
      openZip(path, { lazyEntries: true }, (error, file) => error ? reject(error) : resolve(file));
    });
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === 'AndroidManifest.xml' && entry.uncompressedSize > 0) return;
    }
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code === 'string') throw error;
  }
  throw new ApkUploadError(400, 'A valid Android APK is required');
}

export async function saveTaskApk(request: Request, directory: string, inspect?: (path: string) => Promise<void>) {
  if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
    throw new ApkUploadError(415, 'Content-Type must be application/octet-stream');
  }
  const sizeError = () => new ApkUploadError(413, 'APK exceeds 512 MiB');
  if (Number(request.headers.get('content-length')) > maxApkBytes) throw sizeError();
  if (!request.body) throw new ApkUploadError(400, 'An APK body is required');

  const objects = apkObjects();
  if (!objects) await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(objects ? join(tmpdir(), 'harness-apk-') : join(directory, '.upload-'));
  const path = join(temporary, 'package.apk');
  try {
    const hash = createHash('sha256');
    let size = 0;
    const hashBytes = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > maxApkBytes) return callback(sizeError());
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const source = Readable.fromWeb(request.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(source, hashBytes, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
      signal: request.signal,
    });
    await validateApk(path);
    if (inspect) await inspect(path);
    request.signal.throwIfAborted();
    const apkId = hash.digest('hex');
    if (objects) await objects.save(apkId, path, size);
    else await rename(path, apkPath(directory, apkId));
    return apkId;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function hasTaskApk(directory: string, apkId: string) {
  const objects = apkObjects();
  if (objects) return (await objects.size(apkId)) !== null;
  try {
    const metadata = await lstat(apkPath(directory, apkId));
    return metadata.isFile() && metadata.size > 0 && metadata.size <= maxApkBytes;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function downloadTaskApk(directory: string, apkId: string) {
  const objects = apkObjects();
  if (objects) return objects.download(apkId);
  const file = await open(apkPath(directory, apkId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (isMissing(error) || error.code === 'ELOOP') return null;
      throw error;
    });
  if (!file) return null;
  try {
    const metadata = await file.stat();
    if (metadata.isFile() && metadata.size > 0 && metadata.size <= maxApkBytes) {
      const body = file.readableWebStream({ autoClose: true }) as unknown as ReadableStream;
      return new Response(body, { headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(metadata.size),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      } });
    }
  } catch (error) {
    await file.close();
    throw error;
  }
  await file.close();
  return null;
}
