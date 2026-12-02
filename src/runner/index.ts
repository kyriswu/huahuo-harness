// Existing source checkouts may still invoke this path. Route that command to
// the same native worker and state lock as the desktop and npm launchers.
if (!process.argv.includes('--runner-only')) process.argv.push('--runner-only');
await import(new URL('../../scripts/local.mjs', import.meta.url).href);
