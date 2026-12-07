// Prepare a separate XCTest source tree for the team's normal signing build.
import { copyFile, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const [input, output] = process.argv.slice(2);
if (!input || !output || process.argv.length !== 4) {
  throw Error('Usage: node scripts/prepare-paired-wda.mjs WDA_SOURCE NEW_DIRECTORY');
}
const source = await realpath(input);
const dest = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
if (dest === source || dest.startsWith(source + sep)) {
  throw Error('Choose a new directory outside the source project.');
}
const runner = 'WebDriverAgentRunner/UITestingUITests.m';
const original = await readFile(join(source, runner), 'utf8');
const anchor = '  [webServer startServing];';
if (original.split(anchor).length !== 2 || original.includes('HHPairedWDA')) {
  throw Error('Unrecognized WDA XCTest runner.');
}
const patched = '#import "HHPairedWDA.m"\n' + original.replace(anchor, [
  '  HHPairedWDA *paired = [HHPairedWDA new];',
  '  [paired start];',
  '  @try { [webServer startServing]; }',
  '  @finally { [paired stop]; }',
].join('\n'));
await mkdir(dest);
try {
  await cp(source, dest, {
    recursive: true, force: false,
    filter: entry => !['.git', 'node_modules', 'build', 'DerivedData'].includes(basename(entry)),
  });
  const relay = fileURLToPath(new URL('../runner-go/platform/ios/wda-support/HHPairedWDA.m', import.meta.url));
  await copyFile(relay, join(dest, 'WebDriverAgentRunner/HHPairedWDA.m'));
  // CocoaAsyncSocket splits interface:port on every colon. Preserve literal
  // IPv6 addresses and normalize them to the getifaddrs/inet_ntop spelling.
  const socketFile = join(dest, 'WebDriverAgentLib/Vendor/CocoaAsyncSocket/GCDAsyncSocket.m');
  const socketSource = await readFile(socketFile, 'utf8');
  const socketAnchor = 'NSArray *components = [interfaceDescription componentsSeparatedByString:@":"];';
  if (socketSource.split(socketAnchor).length !== 2 || !socketSource.includes('<arpa/inet.h>')) {
    throw Error('Unrecognized WDA socket interface parser.');
  }
  const socketPatch = `${socketAnchor}
  if (components.count > 2) {
    struct in6_addr address;
    char canonical[INET6_ADDRSTRLEN];
    BOOL valid = inet_pton(AF_INET6, interfaceDescription.UTF8String, &address) == 1
      && inet_ntop(AF_INET6, &address, canonical, sizeof(canonical)) != NULL;
    // Keep malformed colon-rich input as one unknown interface, never ANY.
    components = @[valid ? [NSString stringWithUTF8String:canonical] : interfaceDescription];
  }`;
  await writeFile(socketFile, socketSource.replace(socketAnchor, socketPatch));
  await writeFile(join(dest, runner), patched);
} catch (error) {
  await rm(dest, { recursive: true, force: true });
  throw error;
}
