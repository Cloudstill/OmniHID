const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { desktopRuntimePaths } = require('../dist-electron/runtime-paths.js');
const { createProfileStore } = require('../dist-electron/profile-store.js');

test('portable layout honors per-user state and never falls back to checkout/PATH', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihid relocated '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { packaged: true, platform: 'win32', resourcesPath: path.join(dir, 'portable', 'resources'),
    userData: path.join(dir, 'user state'), developmentRoot: path.join(dir, 'absent checkout') };
  const layout = desktopRuntimePaths(opts);
  assert.equal(layout.dbDir, path.join(opts.resourcesPath, 'device-db'));
  for (const args of [['probe','--json'], ['watch','--json'], ['watch-app','--json'], ['validate-db']]) {
    const cmd = layout.nativeCommand(...args);
    assert.deepEqual(cmd, { file: path.join(opts.resourcesPath, 'bin', 'omnihid-cli.exe'),
      cwd: opts.resourcesPath, args: ['--db-dir', layout.dbDir, '--cache-file',
        path.join(opts.userData, 'state_cache.json'), ...args] });
  }
  const config = { autoSwitchEnabled: true, rules: [] };
  const onError = err => { throw err; };
  createProfileStore(layout.profilesFile, onError).save(config);
  assert.deepEqual(createProfileStore(layout.profilesFile, onError).getForEditing(), config);
  assert.equal(fs.existsSync(opts.developmentRoot), false);
  assert.equal(fs.existsSync(opts.resourcesPath), false);
});

test('development retains existing checkout state and prefers release over debug', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihid checkout '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const layout = desktopRuntimePaths({ packaged: false, platform: 'win32',
    resourcesPath: 'unused', userData: 'unused', developmentRoot: root });
  assert.equal(layout.profilesFile, path.join(root, '.omnihid', 'profiles.json'));
  assert.equal(layout.nativeCommand('watch').file, 'omnihid-cli');
  for (const mode of ['debug', 'release']) {
    const bin = path.join(root, 'target', mode, 'omnihid-cli.exe');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '');
    assert.equal(layout.nativeCommand('watch').file, bin);
  }
});
