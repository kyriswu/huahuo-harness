import { createHash } from 'node:crypto';

function digest(identity: string): string {
  return createHash('sha256').update(identity).digest('hex');
}

export function androidHardwareHash(serial: string): string | undefined {
  if (!/^[a-z0-9_-]{3,128}$/i.test(serial) || /^(unknown|null|none|0+)$/i.test(serial)) return;
  return digest(serial);
}

export function iosHardwareHash(udid: string): string {
  return digest(`ios:${udid.toLowerCase()}`);
}

export function emulatorHardwareHash(nodeId: string, id: string): string {
  return digest(`android-emulator:${nodeId}:${id}`);
}
