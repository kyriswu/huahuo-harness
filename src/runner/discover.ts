import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type Platform = 'android' | 'ios';

export interface DeviceRecord {
  id: string;
  transportId?: string;
  platform: Platform;
  model: string;
  osVersion?: string;
  connection: 'connected' | 'unauthorized' | 'offline';
}

const execute = promisify(execFile);

async function run(program: string, args: string[]) {
  const { stdout } = await execute(program, args, {
    encoding: 'utf8',
    timeout: 8_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

function androidConnection(state: string): DeviceRecord['connection'] {
  if (state === 'device') return 'connected';
  if (state === 'unauthorized' || state === 'authorizing') return 'unauthorized';
  return 'offline';
}

const connectionPriority = { connected: 2, unauthorized: 1, offline: 0 };

export function parseAdbDevices(listing: string, emulatorId?: string): DeviceRecord[] {
  if (emulatorId && !/^emulator-\d+$/.test(emulatorId)) {
    throw new Error('HARNESS_ANDROID_EMULATOR_ID must be an exact emulator serial');
  }
  const [heading, ...lines] = listing.trim().split(/\r?\n/);
  if (heading !== 'List of devices attached') throw new Error('Unexpected ADB device list');

  const devices = new Map<string, DeviceRecord>();
  for (const line of lines) {
    // An ADB TLS mDNS collision can add a literal ` (2)` to the service name.
    const parsed = /^(adb-\S+(?: \(\d+\))?\._adb-tls-connect\._tcp\.?|\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line.trim());
    if (!parsed) continue;
    const [, serial, state, details] = parsed;
    const id = serial.replace(/^(adb-\S+) \(\d+\)(\._adb-tls-connect\._tcp\.?)$/, '$1$2');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) continue;
    if (/^emulator-\d+$/.test(id) && id !== emulatorId) continue;
    const modelTag = details?.split(/\s+/).find((property) => property.startsWith('model:'));
    const device: DeviceRecord = {
      id,
      platform: 'android',
      model: modelTag?.slice('model:'.length).replaceAll('_', ' ') || 'Unknown Android device',
      connection: androidConnection(state),
      ...(serial === id ? {} : { transportId: serial }),
    };
    const previous = devices.get(id);
    const priority = connectionPriority[device.connection];
    const previousSerial = previous?.transportId ?? id;
    if (!previous || priority > connectionPriority[previous.connection] || (
      priority === connectionPriority[previous.connection]
      && (serial === id || (previousSerial !== id && serial < previousSerial))
    )) {
      devices.set(id, device);
    }
  }
  return [...devices.values()];
}

async function discoverAndroid(): Promise<DeviceRecord[]> {
  const listing = await run('adb', ['devices', '-l']);
  const devices = parseAdbDevices(listing, process.env.HARNESS_ANDROID_EMULATOR_ID);
  return Promise.all(devices.map(async (device) => {
    if (device.connection !== 'connected') return device;
    try {
      const osVersion = (await run('adb', [
        '-s', device.transportId ?? device.id, 'shell', 'getprop', 'ro.build.version.release',
      ])).trim();
      return osVersion ? { ...device, osVersion } : device;
    } catch {
      // The inventory remains authoritative if an optional property cannot be read.
      return device;
    }
  }));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readIosDevice(value: unknown): DeviceRecord | undefined {
  const device = record(value);
  const properties = record(device?.properties);
  const hardware = record(properties?.hardware);
  const legacyHardware = record(device?.hardwareProperties);
  if (!hardware && !legacyHardware) throw new Error('Unexpected CoreDevice hardware properties');

  const platform = nonempty(hardware?.platform) ?? nonempty(legacyHardware?.platform);
  const reality = nonempty(hardware?.reality) ?? nonempty(legacyHardware?.reality);
  const productType = nonempty(hardware?.productType) ?? nonempty(legacyHardware?.productType);
  const connection = record(properties?.connection);
  const legacyConnection = record(device?.connectionProperties);
  const transport = nonempty(connection?.transportType) ?? nonempty(legacyConnection?.transportType);
  if (reality === 'simulated' || transport === 'sameMachine') return undefined;
  if (platform?.toLowerCase() !== 'ios' && platform?.toLowerCase() !== 'ipados') return undefined;
  if (reality !== 'physical' && !/^(iPhone|iPad)\d/.test(productType ?? '')) return undefined;

  const id = nonempty(hardware?.udid) ?? nonempty(legacyHardware?.udid);
  // Unpaired devices may not expose a physical UDID. A CoreDevice identifier
  // cannot be used in its place when opening an Appium session.
  if (!id) return undefined;

  const state = nonempty(connection?.state) ?? nonempty(legacyConnection?.tunnelState);
  const pairing = nonempty(connection?.pairingState) ?? nonempty(legacyConnection?.pairingState);
  // CoreDevice can open a tunnel on demand when a wired device is idle.
  const reachable = state === 'connected' || state === 'available' || (
    transport === 'wired' && state === 'disconnected'
  );
  const result: DeviceRecord = {
    id,
    platform: 'ios',
    model: nonempty(hardware?.marketingName)
      ?? nonempty(legacyHardware?.marketingName)
      ?? productType
      ?? 'Unknown iOS device',
    connection: !reachable ? 'offline' : pairing === 'paired' ? 'connected' : 'unauthorized',
  };
  const version = record(properties?.software)?.osVersionNumber;
  const osVersion = nonempty(version)
    ?? nonempty(record(version)?.stringValue)
    ?? nonempty(record(device?.deviceProperties)?.osVersionNumber);
  if (osVersion) result.osVersion = osVersion;
  return result;
}

async function discoverIos(): Promise<DeviceRecord[]> {
  const temp = await mkdtemp(join(tmpdir(), 'huahuo-devices-'));
  const path = join(temp, 'devices.json');
  try {
    await run('xcrun', ['devicectl', 'list', 'devices', '--quiet', '--json-output', path]);
    const json = record(JSON.parse(await readFile(path, 'utf8')));
    const devices = record(json?.result)?.devices;
    if (record(json?.info)?.outcome !== 'success' || !Array.isArray(devices)) {
      throw new Error('Unexpected CoreDevice device list');
    }
    return devices.map(readIosDevice).filter((device): device is DeviceRecord => Boolean(device));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function discoverDevices(): Promise<{
  devices: DeviceRecord[];
  unavailablePlatforms: Platform[];
}> {
  const [android, ios] = await Promise.allSettled([discoverAndroid(), discoverIos()]);
  const devices: DeviceRecord[] = [];
  const unavailablePlatforms: Platform[] = [];
  if (android.status === 'fulfilled') devices.push(...android.value);
  else unavailablePlatforms.push('android');
  if (ios.status === 'fulfilled') devices.push(...ios.value);
  else unavailablePlatforms.push('ios');
  return { devices, unavailablePlatforms };
}
