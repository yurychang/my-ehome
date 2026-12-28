import { cpSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import electron from 'electron'
import { execFileSync } from 'node:child_process'
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const dir = 'release/My EHome',
  app = dir + '/resources/app'
mkdirSync(dir, { recursive: true })
cpSync(dirname(electron), dir, {
  recursive: true,
  filter: (p) => !p.endsWith('electron.exe') && !p.endsWith('default_app.asar'),
})
copyFileSync(electron, dir + '/My EHome.exe')
cpSync('build', app + '/build', { recursive: true })
writeFileSync(
  app + '/package.json',
  JSON.stringify({
    name: pkg.name,
    productName: pkg.productName,
    version: pkg.version,
    main: pkg.main,
    bin: pkg.bin,
  }),
)
for (const lib of ['react', 'react-dom', 'scheduler', 'lucide-react']) {
  const license = readFileSync('node_modules/' + lib + '/LICENSE', 'utf8')
  writeFileSync(dir + '/LICENSE-' + lib + '.txt', license)
}
// 指定 Windows 內建的 bsdtar。PATH 上若先找到 Git 的 GNU tar，無法產生 ZIP。
execFileSync(process.env.SystemRoot + '/System32/tar.exe', ['-a', '-cf', 'release/My-EHome-win-x64.zip', '-C', 'release', 'My EHome'])
