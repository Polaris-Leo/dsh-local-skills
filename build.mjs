import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
const { name } = JSON.parse(readFileSync('package.json'))
const css = readFileSync('src/client.css', 'utf8')
// DSH loads a single client entry. Keep the worker self-contained so
// searches also work in the desktop app and offline.
const worker = await build({
  entryPoints: ['src/search-worker.mjs'],
  bundle: true,
  target: 'es2022',
  minify: true,
  write: false,
})
await build({
  entryPoints: ['src/client.jsx'],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  minify: true,
  target: 'es2022',
  define: { __SEARCH_WORKER__: JSON.stringify(worker.outputFiles[0].text) },
  charset: 'utf8',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)}, factory: (require) => { const module = { exports: {} };`,
  },
  footer: {
    js: `return module.exports; }, meta: () => ({ stylesheets: { 'src/client.css': { text: () => ${JSON.stringify(css)} } } }) });`,
  },
})
