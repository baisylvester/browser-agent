import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';

// Keep build discovery inside this project. esbuild's native resolver otherwise
// probes parent directories even when all source and dependencies are local.
export function projectResolver(root) {
  return {
    name: 'project-files',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        let path;
        if (isAbsolute(args.path) || args.path.startsWith('.')) {
          const candidate = resolve(args.resolveDir || root, args.path);
          const candidates = [
            candidate,
            `${candidate}.ts`,
            `${candidate}.tsx`,
            `${candidate}.js`,
            candidate.replace(/\.js$/, '.ts'),
            candidate.replace(/\.js$/, '.tsx'),
            resolve(candidate, 'index.js'),
            resolve(candidate, 'index.ts'),
            resolve(candidate, 'index.tsx'),
          ];
          for (const value of candidates) {
            try {
              if ((await stat(value)).isFile()) {
                path = value;
                break;
              }
            } catch {}
          }
          if (!path) return { errors: [{ text: `Project file not found: ${args.path}` }] };
        } else {
          path = createRequire(args.importer || resolve(root, 'package.json')).resolve(args.path);
        }
        const projectRelative = relative(root, path);
        if (projectRelative.startsWith('..') || isAbsolute(projectRelative))
          return { errors: [{ text: 'Build imports must stay inside the project.' }] };
        return { path, namespace: 'project-file' };
      });
      build.onLoad({ filter: /.*/, namespace: 'project-file' }, async (args) => {
        const extension = extname(args.path).slice(1);
        const loader = ['ts', 'tsx', 'jsx', 'css', 'json'].includes(extension) ? extension : 'js';
        return { contents: await readFile(args.path), loader, resolveDir: dirname(args.path) };
      });
    },
  };
}
