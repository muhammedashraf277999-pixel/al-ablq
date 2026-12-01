import { build } from 'esbuild';
await build({ entryPoints: ['src/cli.ts'], bundle: true, platform: 'node', target: 'node22', format: 'esm', outfile: 'dist/folio-node.mjs',
  external: ['better-sqlite3-multiple-ciphers'], banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
