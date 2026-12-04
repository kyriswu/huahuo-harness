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
  await writeFile(join(dest, runner), patched);
} catch (error) {
  await rm(dest, { recursive: true, force: true });
  throw error;
}
