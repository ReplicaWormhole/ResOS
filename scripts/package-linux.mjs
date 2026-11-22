import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const commit = process.argv[2];
if (!/^[0-9a-f]{7,40}$/.test(commit))
  throw new Error('Pass the current commit ID as the first argument.');

const outputDirectory = resolve(projectRoot, 'release', commit);
const builderCli = resolve(projectRoot, 'node_modules/electron-builder/cli.js');
execFileSync(
  process.execPath,
  [
    builderCli,
    '--linux',
    'deb',
    '--x64',
    '--publish',
    'never',
    `--config.directories.output=${outputDirectory}`,
  ],
  { cwd: projectRoot, stdio: 'inherit' },
);
