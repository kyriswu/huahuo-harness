import OSS from 'ali-oss';
import { Readable } from 'node:stream';
import { apkIdSchema } from '../shared/protocol.js';

export const maxApkBytes = 512 * 1024 * 1024;

function checkedLength(headers: object, digest: string) {
  const fields = headers as Record<string, unknown>;
  const size = Number(fields['content-length']);
  if (!Number.isSafeInteger(size) || size < 1 || size > maxApkBytes || fields['x-oss-meta-sha256'] !== digest) {
    throw new Error('Invalid APK object metadata');
  }
  return size;
}

function missing(error: unknown) {
  return (error as { status?: number } | null)?.status === 404;
}

interface ObjectClient {
  head(key: string): Promise<{ res: { headers: object } }>;
  put(key: string, file: string, options: OSS.PutObjectOptions): Promise<unknown>;
  getStream(key: string): Promise<{ stream?: unknown; res: { headers: object } }>;
}

export class ApkObjects {
  constructor(private client: ObjectClient, private prefix: string) {}

  private key(id: string) {
    return this.prefix + '/' + apkIdSchema.parse(id) + '.apk';
  }

  async size(id: string) {
    try {
      const { res } = await this.client.head(this.key(id));
      return checkedLength(res.headers, id);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async save(id: string, path: string, size: number) {
    const existing = await this.size(id);
    if (existing !== null) {
      if (existing !== size) throw new Error('Existing APK size mismatch');
      return;
    }
    try {
      await this.client.put(this.key(id), path, {
        mime: 'application/vnd.android.package-archive',
        headers: { 'x-oss-meta-sha256': id, 'x-oss-object-acl': 'private', 'x-oss-forbid-overwrite': 'true' },
      });
    } catch (error) {
      // A concurrent publisher may have inserted the same content after HEAD.
      if ((error as { code?: string })?.code !== 'FileAlreadyExists' || await this.size(id) !== size) throw error;
    }
  }

  async download(id: string) {
    const result = await this.client.getStream(this.key(id)).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
    if (!result) return null;
    const stream = result.stream;
    if (!(stream instanceof Readable)) throw new Error('Invalid OSS download stream');
    try {
      const size = checkedLength(result.res.headers, id);
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array<ArrayBuffer>>, { headers: {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(size),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }
}

let active: ApkObjects | undefined;
export function apkObjects() {
  const bucket = process.env.HARNESS_APK_OSS_BUCKET;
  if (!bucket) return;
  if (active) return active;
  const region = process.env.HARNESS_APK_OSS_REGION;
  const prefix = process.env.HARNESS_APK_OSS_PREFIX || 'huahuo/harness/apks';
  const accessKeyId = process.env.ALIYUN_RAM_ACCESS_KEY_ID;
  const accessKeySecret = process.env.ALIYUN_RAM_ACCESS_KEY_SECRET;
  if (!accessKeyId || !accessKeySecret || !/^oss-[a-z0-9-]+$/.test(region || '') ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[\w-]+(?:\/[\w-]+)*$/.test(prefix)) {
    throw new Error('Incomplete or invalid APK OSS configuration');
  }
  return active = new ApkObjects(new OSS({ region, bucket, accessKeyId, accessKeySecret,
    internal: process.env.HARNESS_APK_OSS_INTERNAL === 'true',
    secure: true, authorizationV4: true, timeout: 300_000, stsToken: process.env.ALIYUN_RAM_SECURITY_TOKEN,
  }), prefix);
}
