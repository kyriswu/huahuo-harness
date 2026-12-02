import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { androidHardwareHash, emulatorHardwareHash, iosHardwareHash } from '../shared/identity.js';

export type Platform = 'android' | 'ios';

export interface DeviceRecord {
  id: string;
  transportId?: string;
  usb?: true;
  platform: Platform;
  model: string;
  name?: string | null;
  osVersion?: string;
  hardwareHash?: string;
  wdaBaseUrl?: string;
  connection: 'connected' | 'unauthorized' | 'offline';
}

export function deviceTransportPriority(
  device: DeviceRecord, transport: string, currentTransport?: string, keepCurrent = false,
): number {
  if (device.connection === 'offline') return 0;
  if (device.connection === 'unauthorized') return 1;
  if (device.platform === 'android' && /\s/.test(transport)) return 2;

  const isCurrent = transport === currentTransport;
  if (isCurrent && keepCurrent) return 7;
  const preferred = device.usb ? 3 : 5;
  return preferred + Number(isCurrent);
}

const execute = promisify(execFile);

async function run(program: string, args: string[], timeout = 8_000) {
  const { stdout } = await execute(program, args, {
    encoding: 'utf8',
    timeout,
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
    const properties = details?.split(/\s+/) ?? [];
    const modelTag = properties.find((property) => property.startsWith('model:'));
    const device: DeviceRecord = {
      id,
      platform: 'android',
      model: modelTag?.slice('model:'.length).replaceAll('_', ' ') || 'Unknown Android device',
      connection: androidConnection(state),
      ...(serial === id ? {} : { transportId: serial }),
      ...(properties.some((property) => property.startsWith('usb:')) ? { usb: true } : {}),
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
    if (device.id.startsWith('emulator-')) {
      device.hardwareHash = emulatorHardwareHash(process.env.HARNESS_NODE_ID || 'huahuo-mac', device.id);
    }
    const shell = ['-s', device.transportId ?? device.id, 'shell'];
    const [properties, deviceName] = await Promise.allSettled([
      run('adb', [...shell, 'getprop ro.build.version.release; getprop ro.serialno']),
      run('adb', [...shell, 'settings', 'get', 'global', 'device_name'], 2_000),
    ]);
    if (properties.status === 'fulfilled') {
      const [osVersion, serial] = properties.value.split(/\r?\n/).map((property) => property.trim());
      if (osVersion) device.osVersion = osVersion;
      if (serial && !device.hardwareHash) device.hardwareHash = androidHardwareHash(serial);
    }
    if (deviceName.status === 'fulfilled') {
      const value = deviceName.value.trim();
      const name = !value || value === 'null' ? null : readDeviceName(value);
      if (name !== undefined) device.name = name;
    }
    return device;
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

function readDeviceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  // Truncate to the protocol limit without splitting a surrogate pair.
  return name.slice(0, 128).replace(/\p{Surrogate}$/u, '').trimEnd() || undefined;
}

export async function discoverNodeName(): Promise<string | undefined> {
  if (process.platform === 'darwin') {
    const computerName = await run('/usr/sbin/scutil', ['--get', 'ComputerName'], 2_000).catch(() => undefined);
    if (computerName) {
      const name = readDeviceName(computerName);
      if (name) return name;
    }
  }
  return readDeviceName(hostname());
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
    hardwareHash: iosHardwareHash(id),
    platform: 'ios',
    model: nonempty(hardware?.marketingName)
      ?? nonempty(legacyHardware?.marketingName)
      ?? productType
      ?? 'Unknown iOS device',
    connection: !reachable ? 'offline' : pairing === 'paired' ? 'connected' : 'unauthorized',
  };
  const legacyDeviceProperties = record(device?.deviceProperties);
  const name = readDeviceName(record(properties?.state)?.name) ?? readDeviceName(legacyDeviceProperties?.name);
  if (name) result.name = name;

  const version = record(properties?.software)?.osVersionNumber;
  const osVersion = nonempty(version)
    ?? nonempty(record(version)?.stringValue)
    ?? nonempty(legacyDeviceProperties?.osVersionNumber);
  if (osVersion) result.osVersion = osVersion;

  const tunnelAddress = nonempty(connection?.tunnelIPAddressString)
    ?? nonempty(legacyConnection?.tunnelIPAddressString);
  // An active CoreDevice Wi-Fi tunnel can reach WDA without Appium's local port forwarder.
  if (transport === 'localNetwork' && state === 'connected' && pairing === 'paired'
    && tunnelAddress && /^fd/i.test(tunnelAddress) && !tunnelAddress.includes('%') && isIPv6(tunnelAddress)) {
    result.wdaBaseUrl = `http://[${tunnelAddress}]`;
  }
  return result;
}

export function parseCoreDeviceDevices(value: unknown): DeviceRecord[] {
  const json = record(value);
  const devices = record(json?.result)?.devices;
  if (record(json?.info)?.outcome !== 'success' || !Array.isArray(devices)) {
    throw new Error('Unexpected CoreDevice device list');
  }
  return devices.map(readIosDevice).filter((device): device is DeviceRecord => Boolean(device));
}

async function discoverIos(): Promise<DeviceRecord[]> {
  const temp = await mkdtemp(join(tmpdir(), 'huahuo-devices-'));
  const path = join(temp, 'devices.json');
  try {
    await run('xcrun', ['devicectl', 'list', 'devices', '--quiet', '--json-output', path]);
    return parseCoreDeviceDevices(JSON.parse(await readFile(path, 'utf8')));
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
