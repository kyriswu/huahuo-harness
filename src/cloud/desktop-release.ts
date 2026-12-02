import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';

const maxManifestBytes = 4_096;
const maxPackageBytes = 128 * 1024 * 1024;
const arcMagic = Buffer.from('xar!');
const archSchema = z.enum(['arm64', 'amd64']);
const versionSchema = z.string().regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
const latestSchema = z.strictObject({ version: versionSchema, preview: z.boolean().optional() });
const manifestSchema = z.strictObject({
  version: versionSchema,
  arch: archSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().min(arcMagic.length + 1).max(maxPackageBytes),
  filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,121}\.pkg$/),
});

export const desktopReleaseHeaders = {
  'Cache-Control': 'private, no-store',
  'Vary': 'Authorization, X-Harness-Runner-Node',
  'X-Content-Type-Options': 'nosniff',
};

function noRelease(artifact: boolean) {
  return artifact
    ? Response.json({ error: 'Desktop release not found' }, { status: 404, headers: desktopReleaseHeaders })
    : new Response(null, { status: 204, headers: desktopReleaseHeaders });
}

function invalidRelease() {
  return Response.json({ error: 'Desktop release unavailable' }, { status: 503, headers: desktopReleaseHeaders });
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function realDirectory(path: string) {
  const info = await lstat(path).catch((error) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error('Invalid release directory');
  return path;
}

function openRegular(path: string) {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function localJSON<T extends z.ZodType>(path: string, schema: T): Promise<z.output<T> | undefined> {
  const file = await openRegular(path);
  if (!file) return undefined;
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size < 2 || before.size > maxManifestBytes) throw new Error('Invalid release metadata');
    const content = Buffer.alloc(Number(before.size));
    const { bytesRead } = await file.read(content, 0, content.length, 0);
    if (bytesRead !== content.length || !unchanged(before, await file.stat({ bigint: true }))) throw new Error('Release metadata changed');
    return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)));
  } finally {
    await file.close();
  }
}

async function verifyPackage(file: FileHandle, size: number, sha256: string, signal: AbortSignal) {
  const before = await file.stat({ bigint: true });
  if (!before.isFile() || before.size !== BigInt(size)) return false;
  const head = Buffer.alloc(arcMagic.length);
  const signature = await file.read(head, 0, head.length, 0);
  if (signature.bytesRead !== head.length || !head.equals(arcMagic)) return false;

  const digest = createHash('sha256');
  const buffer = Buffer.alloc(64 * 1024);
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) return false;
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return digest.digest('hex') === sha256 && unchanged(before, await file.stat({ bigint: true }));
}

export async function serveDesktopRelease(request: Request, configuredDirectory: string | undefined, artifact: boolean, preview = false): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const architecture = archSchema.safeParse(params.get('arch'));
  const requested = versionSchema.safeParse(params.get('version'));
  if (!architecture.success || params.getAll('arch').length !== 1
    || (artifact ? !requested.success || params.getAll('version').length !== 1 : params.has('version'))
    || [...params.keys()].some((name) => name !== 'arch' && name !== 'version')) {
    return Response.json({ error: 'Invalid release request' }, { status: 400, headers: desktopReleaseHeaders });
  }
  if (!configuredDirectory) return noRelease(artifact);

  let file: FileHandle | undefined;
  try {
    const root = await realpath(configuredDirectory).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    const archDirectory = root && await realDirectory(join(root, architecture.data));
    if (!archDirectory) return noRelease(artifact);
    const latest = await localJSON(join(archDirectory, 'latest.json'), latestSchema);
    if (!latest || (requested.success && requested.data !== latest.version)) return noRelease(artifact);
    const version = latest.version;
    const versionDirectory = await realDirectory(join(archDirectory, version + (latest.preview ? '-preview' : '')));
    const manifest = versionDirectory && await localJSON(join(versionDirectory, 'manifest.json'), manifestSchema);
    if (!manifest || !versionDirectory) return artifact ? noRelease(true) : invalidRelease();
    if (manifest.arch !== architecture.data || manifest.version !== version) return invalidRelease();
    const packageName = (internal: boolean) => 'HuahuoRunner-' + version + (internal ? '-preview' : '') + '-macos-' + architecture.data + '.pkg';
    if (latest.preview && manifest.filename !== packageName(true)) return invalidRelease();
    if (manifest.filename === packageName(!preview)) return noRelease(artifact);
    if (manifest.filename !== packageName(preview)) return invalidRelease();
    file = await openRegular(join(versionDirectory, manifest.filename));
    if (!file || !await verifyPackage(file, manifest.size, manifest.sha256, request.signal)) return invalidRelease();
    if (!artifact) return Response.json(manifest, { headers: desktopReleaseHeaders });

    request.signal.throwIfAborted();
    const source = file.createReadStream({ start: 0, end: manifest.size - 1, autoClose: true, signal: request.signal });
    const body = Readable.toWeb(source) as unknown as ReadableStream;
    file = undefined; // The stream now owns the verified descriptor.
    return new Response(body, { headers: {
      ...desktopReleaseHeaders,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(manifest.size),
      'Content-Disposition': `attachment; filename="${manifest.filename}"`,
    } });
  } catch {
    return invalidRelease();
  } finally {
    if (file) await file.close();
  }
}
