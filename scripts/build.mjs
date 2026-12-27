import { build } from 'esbuild'
import { cpSync } from 'node:fs'

await build({
  entryPoints: ['src/main.ts', 'src/preload.ts', 'src/daemon.ts', 'src/mcp.ts', 'src/cli.ts'],
  bundle: true,
  platform: 'node',
  external: ['electron'],
  outdir: 'build',
  outExtension: { '.js': '.cjs' },
})

await build({
  entryPoints: ['src/app.tsx'],
  bundle: true,
  minify: true,
  platform: 'browser',
  outdir: 'build',
  define: { 'process.env.NODE_ENV': '"production"' },
})

cpSync('src/index.html', 'build/index.html')
