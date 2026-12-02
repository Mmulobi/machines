import { copyFile, mkdir } from 'node:fs/promises';

const output = new URL('../dist/site/', import.meta.url);
await mkdir(output, { recursive: true });
await Promise.all([
  ['../public/styles.css', 'styles.css'],
  ['../dist/app.js', 'app.js'],
  ['../dist/domain.js', 'domain.js'],
].map(([source, target]) => copyFile(new URL(source, import.meta.url), new URL(target, output))));
