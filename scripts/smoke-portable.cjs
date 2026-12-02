// Launch the final packaged Electron executable, not electron <repo>. This explicitly
// selects a no-hardware diagnostic; it never starts the normal tray/watchers.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
if (process.argv.length !== 3) throw new Error('Usage: node scripts/smoke-portable.cjs <portable-directory>');
const exe = path.resolve(process.argv[2], process.platform === 'win32' ? 'OmniHID.exe' : 'OmniHID');
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'OmniHID neutral cwd '));
try {
  const userData = path.join(cwd, 'isolated user data');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const result = spawnSync(exe, ['--verify-package', '--verify-package-receipt', '--user-data-dir=' + userData], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000,
  });
  if (result.error) throw result.error;
  const receipt = path.join(userData, 'omnihid-package-verified');
  if (result.status !== 0 || !fs.existsSync(receipt) || fs.readFileSync(receipt, 'utf8') !== 'OK\n')
    throw new Error('Portable package check failed (status ' + result.status + '): ' + result.stderr);
  console.log('Packaged Electron, renderer, preload, bundled CLI and database verified.');
} finally {
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}
