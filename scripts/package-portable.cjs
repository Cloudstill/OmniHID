// Stage a checkout-free desktop acceptance candidate from this checkout's locked build.
// Windows x64 is the distributed target; Linux staging supports no-hardware regression.
const fs = require('node:fs');
const path = require('node:path');

function stagePortable({ desktop, db, electronDist, cli, out, platform }) {
  if (!['win32', 'linux'].includes(platform)) throw new Error('Unsupported portable target');
  const windows = platform === 'win32';
  const srcName = windows ? 'electron.exe' : 'electron';
  const exeName = windows ? 'OmniHID.exe' : 'OmniHID';
  const helper = windows ? 'omnihid-cli.exe' : 'omnihid-cli';
  // Fail closed on an existing output: never mix releases or delete caller-owned files.
  fs.mkdirSync(out);
  const resources = path.join(out, 'resources');
  const app = path.join(resources, 'app');
  try {
    fs.cpSync(electronDist, out, { recursive: true, filter: src => {
      const rel = path.relative(electronDist, src).split(path.sep).join('/');
      return !['resources/app', 'resources/app.asar', 'resources/default_app.asar'].includes(rel);
    } });
    fs.renameSync(path.join(out, srcName), path.join(out, exeName));
    fs.mkdirSync(app, { recursive: true });
    const { version } = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
      name: 'omnihid', productName: 'OmniHID', version, main: 'dist-electron/main.js',
    }));
    for (const dir of ['dist', 'dist-electron']) {
      fs.cpSync(path.join(desktop, dir), path.join(app, dir), { recursive: true });
    }
    for (const entry of ['dist/index.html', 'dist-electron/main.js', 'dist-electron/preload.js',
      'dist-electron/webhid-sniffer-preload.js']) fs.accessSync(path.join(app, entry));
    const bin = path.join(resources, 'bin');
    fs.mkdirSync(bin);
    fs.copyFileSync(cli, path.join(bin, helper));

    // Only runtime database data, never a checkout's .omnihid state, captures or profiles.
    const targetDb = path.join(resources, 'device-db');
    fs.mkdirSync(path.join(targetDb, 'devices'), { recursive: true });
    fs.mkdirSync(path.join(targetDb, 'webhid-directory'));
    for (const file of ['conflicts.json', 'webhid-directory/vendors.json'])
      fs.copyFileSync(path.join(db, file), path.join(targetDb, file));
    const specs = fs.readdirSync(path.join(db, 'devices'), { withFileTypes: true })
      .filter(e => e.isFile() && /\.ya?ml$/i.test(e.name));
    if (!specs.length) throw new Error('No active device profiles');
    for (const { name } of specs)
      fs.copyFileSync(path.join(db, 'devices', name), path.join(targetDb, 'devices', name));
  } catch (error) {
    // We created out exclusively above.
    fs.rmSync(out, { recursive: true, force: true });
    throw error;
  }
  return path.join(out, exeName);
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const desktop = path.join(root, 'apps', 'desktop');
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/package-portable.cjs <new-output-directory>');
  const exe = require(require.resolve('electron', { paths: [desktop] }));
  const cmd = stagePortable({ desktop, db: path.join(root, 'device-db'), electronDist: path.dirname(exe),
    cli: path.join(root, 'target', 'release', process.platform === 'win32' ? 'omnihid-cli.exe' : 'omnihid-cli'),
    platform: process.platform, out: path.resolve(process.argv[2]) });
  console.log(cmd);
}
module.exports = { stagePortable };
