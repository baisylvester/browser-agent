import { build } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { projectResolver } from './project-resolver.mjs';
const outdir = resolve(process.env.AGENT_EXTENSION_OUTDIR ?? 'extension');
const port = Number(process.env.AGENT_EXTENSION_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('Invalid extension backend port.');
const common = {
  absWorkingDir: process.cwd(),
  tsconfigRaw: JSON.parse(await readFile('tsconfig.json', 'utf8')),
  define: { __AGENT_SERVER_PORT__: String(port) },
  plugins: [projectResolver(process.cwd())],
};
await mkdir(outdir, { recursive: true });
const manifest = JSON.parse(await readFile('apps/extension/manifest.json', 'utf8'));
const manifestJson = JSON.stringify(manifest, null, 2).replaceAll(':4317', `:${port}`);
await Promise.all([
  build({
    ...common,
    entryPoints: [resolve('apps/extension/background.ts')],
    outfile: resolve(outdir, 'background.js'),
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    sourcemap: true,
  }),
  build({
    ...common,
    entryPoints: [resolve('apps/extension/content.ts')],
    outfile: resolve(outdir, 'content.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    sourcemap: true,
  }),
  build({
    ...common,
    entryPoints: [resolve('apps/extension/panel.tsx')],
    outfile: resolve(outdir, 'panel.js'),
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    jsx: 'automatic',
    minify: true,
    sourcemap: true,
  }),
  writeFile(resolve(outdir, 'manifest.json'), manifestJson),
  copyFile('apps/extension/sidepanel.html', resolve(outdir, 'sidepanel.html')),
]);
console.log(`Built unpacked extension in ${outdir} (backend port ${port})`);
