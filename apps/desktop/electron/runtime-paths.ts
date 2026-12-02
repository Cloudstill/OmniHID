import * as fs from 'node:fs';
import * as path from 'node:path';

type Runtime = {
  packaged: boolean;
  resourcesPath: string;
  userData: string;
  developmentRoot: string;
  platform: NodeJS.Platform;
};

/** Keep the packaged native executable and the database on the real filesystem.
 * Never use the working directory or search PATH for a missing packaged helper. */
export function desktopRuntimePaths(runtime: Runtime) {
  const root = runtime.packaged ? runtime.resourcesPath : runtime.developmentRoot;
  const stateDir = runtime.packaged ? runtime.userData : path.join(root, '.omnihid');
  const dbDir = path.join(root, 'device-db');
  const cacheFile = path.join(stateDir, 'state_cache.json');
  const cliName = runtime.platform === 'win32' ? 'omnihid-cli.exe' : 'omnihid-cli';
  return {
    dbDir,
    profilesFile: path.join(stateDir, 'profiles.json'),
    nativeCommand(...args: string[]) {
      const file = runtime.packaged ? path.join(root, 'bin', cliName)
        : ['release', 'debug'].map(dir => path.join(root, 'target', dir, cliName))
          .find(candidate => fs.existsSync(candidate)) ?? 'omnihid-cli';
      return { file, cwd: root, args: ['--db-dir', dbDir, '--cache-file', cacheFile, ...args] };
    },
  };
}
