import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Accept only the target physical identity, from either trusted lockdown values
// or a paired CoreDevice detail report. A JSON file is not an Apple plist.
export function iosSetupMajor(data, expected) {
  const invalid = () => { throw new Error('未核实所选 iPhone 的身份、信任或系统版本；请保留手机系统并检查连接。'); };
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{8}-[a-f0-9]{16})$/i.test(expected)) invalid();
  let id, version;
  if (data?.info?.outcome === 'success') {
    const result = data.result;
    const hardware = result?.properties?.hardware;
    const oldHardware = result?.hardwareProperties;
    if (hardware?.udid && oldHardware?.udid && hardware.udid.toLowerCase() !== oldHardware.udid.toLowerCase()) invalid();
    id = hardware?.udid ?? oldHardware?.udid;
    const pairing = result?.properties?.connection?.pairingState ?? result?.connectionProperties?.pairingState;
    if (pairing !== 'paired') invalid();
    const current = result?.properties?.software?.osVersionNumber;
    version = (typeof current === 'string' ? current : current?.stringValue) ?? result?.deviceProperties?.osVersionNumber;
  } else {
    id = data?.UniqueDeviceID;
    version = data?.ProductVersion;
  }
  if (typeof id !== 'string' || id.toLowerCase() !== expected.toLowerCase() ||
    typeof version !== 'string' || !/^[0-9]{1,3}(\.[0-9]{1,3}){0,3}$/.test(version)) invalid();
  const major = Number(version.split('.')[0]);
  if (major < 15) invalid();
  return major;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(iosSetupMajor(JSON.parse(readFileSync(process.argv[2], 'utf8')), process.argv[3]));
}
