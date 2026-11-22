import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { URL } from 'node:url';

const { version } = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8'),
);
const name = 'resos_' + version + '_amd64.deb';
const commit = process.argv[2];
if (!/^[0-9a-f]{7,40}$/.test(commit))
  throw new Error('Pass the packaged commit ID as the first argument.');
const release = new URL(`../release/${commit}/`, import.meta.url);
const hash = createHash('sha256');
for await (const chunk of createReadStream(new URL(name, release)))
  hash.update(chunk);
await writeFile(
  new URL(name + '.sha256', release),
  hash.digest('hex') + '  ' + name + '\n',
);
