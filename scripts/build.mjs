import { build } from 'esbuild'
import { cpSync, existsSync, readFileSync } from 'node:fs'

// Google Cloud Console 下載的「桌面應用程式」用戶端 JSON，不納入版本控制
const google = existsSync('google-oauth.json')
  ? JSON.parse(readFileSync('google-oauth.json', 'utf8')).installed
  : {
      client_id: process.env.EHOME_GOOGLE_CLIENT_ID,
      client_secret: process.env.EHOME_GOOGLE_CLIENT_SECRET,
    }
if (!google) throw new Error('google-oauth.json 必須是「桌面應用程式」類型的 OAuth 用戶端')
if (!google.client_id) console.warn('未設定 Google OAuth 用戶端，此建置無法登入 Google Drive (見 docs/development/google-oauth.md)')

await build({
  entryPoints: ['src/main.ts', 'src/preload.ts', 'src/daemon.ts', 'src/mcp.ts', 'src/cli.ts'],
  bundle: true,
  platform: 'node',
  external: ['electron'],
  define: google.client_id
    ? {
        'process.env.EHOME_GOOGLE_CLIENT_ID': JSON.stringify(google.client_id),
        'process.env.EHOME_GOOGLE_CLIENT_SECRET': JSON.stringify(google.client_secret || ''),
      }
    : {},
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
