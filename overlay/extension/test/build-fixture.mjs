// Builds two self-contained pages (scripts inlined, so they also work as data: URLs):
//   test/fixture.built.html  form page with lib/page-runtime.ts as window.PageRuntime
//   test/overlay.built.html  the same page with the chat overlay mounted on a fake chrome API
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { projectResolver } from './project-resolver.mjs';

const here = new URL('.', import.meta.url);
const path = (rel) => fileURLToPath(new URL(rel, here));
const projectRoot = path('../../');

// Vite's `?inline` CSS import, for esbuild.
const inlineCss = {
  name: 'inline-css',
  setup(b) {
    b.onResolve({ filter: /\.css\?inline$/ }, (a) => ({
      path: fileURLToPath(new URL(a.path.replace('?inline', ''), `file:///${a.resolveDir.replace(/\\/g, '/')}/`)),
      namespace: 'inline-css',
    }));
    b.onLoad({ filter: /.*/, namespace: 'inline-css' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text' }));
  },
};

async function bundle(entry, extra = {}) {
  const { outputFiles } = await build({
    entryPoints: [path(entry)], bundle: true, write: false, jsx: 'automatic',
    absWorkingDir: projectRoot, tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
    define: { 'process.env.NODE_ENV': '"production"' }, minify: !process.env.DEBUG, plugins: [inlineCss, projectResolver(projectRoot)], ...extra,
  });
  return outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}

const page = readFileSync(path('fixture.html'), 'utf8');
const tag = '<script src="./runtime.bundle.js"></script>';

const runtime = await bundle('../lib/page-runtime.ts', { format: 'iife', globalName: 'PageRuntime' });
writeFileSync(path('fixture.built.html'), page.replace(tag, () => `<script>${runtime}</script>`));

const overlay = await bundle('overlay-preview.tsx', { format: 'esm' });
writeFileSync(path('overlay.built.html'), page.replace(tag, () => `<script>${runtime}</script><script type="module">${overlay}</script>`));

console.log('Wrote test/fixture.built.html and test/overlay.built.html');
