import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- 1. pick a private root ------------------------------------------------
// Prefer an explicit parent (CI/ops can point it at a scratch volume); otherwise
// the OS temp dir. Never a production path.
const parent = process.env.DSH_TEST_ISOLATION_PARENT || tmpdir();
const root = mkdtempSync(join(parent, 'dsh-isolated-home-'));
const fakeHome = join(root, 'home');
const configDir = join(fakeHome, '.config', 'dsh-adapter');

for (const dir of [
  configDir,
  join(configDir, 'notify'),
  join(configDir, 'notify', 'receivers'),
  join(configDir, 'notify', 'routes'),
  join(configDir, 'notify', 'records'),
  join(configDir, 'notify-routes'),
  join(configDir, 'cwd-locks'),
  join(configDir, 'shared-sessions'),
  join(configDir, 'status.d'),
  join(fakeHome, '.codex'),
]) mkdirSync(dir, { recursive: true, mode: 0o700 });

// A throwaway hub token so auth code has something to read. It is generated here
// and belongs to the isolated root only — never the operator's credential.
writeFileSync(join(configDir, 'hub-token'), 'a'.repeat(64) + '\n', { mode: 0o600 });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ mode: 'hub', default_effort: 'high' }) + '\n', { mode: 0o600 });

// Keep child processes isolated and let tests narrow HOME to their own fixture.
process.env.HOME = process.env.USERPROFILE = fakeHome;
process.env.CODEX_HOME = join(fakeHome, '.codex');
// ---- 3. point every DSH_ADAPTER_* override at the isolated root ------------
// Any inherited value could name a real directory, so they are all overwritten.
process.env.DSH_TEST_ISOLATION_ROOT = root;
process.env.DSH_TEST_ISOLATION_HOME = fakeHome;
process.env.DSH_ADAPTER_NOTIFY_DIR = join(configDir, 'notify');
process.env.DSH_ADAPTER_NOTIFY_ROUTE_DIR = join(configDir, 'notify-routes');
process.env.DSH_ADAPTER_NOTIFY_BINDING_FILE = join(configDir, 'notify.json');
process.env.DSH_ADAPTER_LOCK_DIR = join(configDir, 'cwd-locks');
process.env.DSH_ADAPTER_SHARED_SESSION_DIR = join(configDir, 'shared-sessions');

// ---- 5. clean up the temp root when the process exits ---------------------
// Only resources created by THIS process under THIS root are removed.
const cleanup = () => {
  if (process.env.DSH_TEST_ISOLATION_KEEP === '1') return;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
};
process.once('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => { cleanup(); process.exit(128 + (sig === 'SIGINT' ? 2 : 15)); });
}

// A single line so a test can assert the isolation is live.
if (process.env.DSH_TEST_ISOLATION_VERBOSE === '1') {
  process.stderr.write(`[test-isolation] root=${root}\n`);
}
