// Bundles embed/index.ts into one ES module a site can load to get the agent overlay in-page.
//   node build-embed.mjs [outfile]   (default: .output/embed/browser-agent.js)
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { projectResolver } from './test/project-resolver.mjs';

const path = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const outfile = process.argv[2] ?? path('.output/embed/browser-agent.js');

// Vite's `?inline` CSS import, for esbuild.
const inlineCss = {
  name: 'inline-css',
  setup(b) {
    b.onResolve({ filter: /\.css\?inline$/ }, (a) => ({ path: `${a.resolveDir}/${a.path.replace('?inline', '')}`, namespace: 'inline-css' }));
    b.onLoad({ filter: /.*/, namespace: 'inline-css' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text' }));
  },
};

await build({
  entryPoints: [path('embed/index.ts')], bundle: true, format: 'esm', outfile, minify: true,
  jsx: 'automatic', absWorkingDir: path('../'), tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  define: { 'process.env.NODE_ENV': '"production"' }, plugins: [inlineCss, projectResolver(path('../'))],
});
console.log(`Wrote ${outfile}`);
