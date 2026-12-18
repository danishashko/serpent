import { build } from 'esbuild';
import { chmod, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';

const here = file => fileURLToPath(new URL(file, import.meta.url));
const pkg = JSON.parse(readFileSync(here('package.json'), 'utf8'));
const output = here('dist/index.cjs');
const result = await build({
  entryPoints: [here('src/index.ts')],
  outfile: output,
  bundle: true,
  platform: 'node',
  target: 'node22.14',
  format: 'cjs',
  packages: 'external',
  metafile: true,
  banner: { js: '#!/usr/bin/env node' },
  define: { SERPENT_VERSION: JSON.stringify(pkg.version) },
  plugins: [{
    name: 'node-drivers',
    setup(builder) {
      builder.onResolve({ filter: /^\.\/database-driver$/ }, () => ({ path: here('src/database.ts') }));
      builder.onResolve({ filter: /^\.\/renderer-electron$/ }, () => ({ path: here('src/renderer.ts') }));
    },
  }],
});
for (const { imports } of Object.values(result.metafile.outputs)) {
  for (const { path } of imports) {
    if (!path.startsWith('node:') && !builtinModules.includes(path) && !Object.hasOwn(pkg.dependencies, path)) {
      throw new Error('Unexpected CLI dependency: ' + path);
    }
  }
}
await chmod(output, 0o755);
await copyFile(here('../LICENSE'), here('LICENSE'));
