// 用法: npm run release -- [patch|minor|major|x.y.z] [--dry-run]
// 檢查後更新版本、建立標籤並推送，由 .github/workflows/release.yml 測試與發布。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const [bump, ...extra] = args.filter((x) => x !== '--dry-run')
const fail = (message) => {
  console.error('無法發布: ' + message)
  process.exit(1)
}
const run = (cmd, params, options = {}) =>
  (execFileSync(cmd, params, {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    ...options,
  }) || '').trim()
const git = (...params) => run('git', params)
// 遠端操作沿用 gh 的登入，不彈出驗證視窗
const remote = (...params) =>
  git('-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...params)
const version = () => JSON.parse(readFileSync('package.json', 'utf8')).version

if (extra.length || (bump && !/^(patch|minor|major|\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/.test(bump)))
  fail('參數須為 patch、minor、major 或完整版本，例如 0.6.0-beta.1')

try {
  if (git('branch', '--show-current') !== 'main') fail('只能從 main 發布')
  if (git('status', '--porcelain')) fail('工作區有未提交的變更')

  const secrets = run('gh', ['secret', 'list', '--json', 'name', '--jq', '.[].name']).split(/\r?\n/)
  const missing = ['EHOME_GOOGLE_CLIENT_ID', 'EHOME_GOOGLE_CLIENT_SECRET'].filter((x) => !secrets.includes(x))
  if (missing.length) fail(`GitHub 缺少 ${missing.join('、')}，設定方式見 docs/development/release.md`)

  remote('fetch', 'origin', 'main')
  if (git('rev-list', '--count', 'HEAD..FETCH_HEAD') !== '0') fail('遠端 main 有新的提交，請先合併')

  // 先確認目前版本的狀態。未指定版本時，發布 package.json 的版本。
  const published = (tag) => Boolean(remote('ls-remote', '--tags', 'origin', 'refs/tags/' + tag))
  if (!bump && published('v' + version()))
    fail(`v${version()} 已發布，請指定新版本，例如 npm run release -- patch`)
  if (bump && /^\d/.test(bump) && published('v' + bump)) fail(`v${bump} 已發布`)

  const commits = git('rev-list', '--count', 'FETCH_HEAD..HEAD')
  console.log(`版本: ${bump ? `${version()} → ${bump}` : version()}，將一併推送 main 上的 ${commits} 個提交`)
  if (dryRun) {
    console.log('檢查通過。這是試跑，沒有變更或推送任何內容。')
    process.exit(0)
  }

  // npm 在 Windows 是 .cmd，須經由 shell 執行。bump 已在上方驗證格式。
  if (bump) run(`npm version ${bump} -m "發布 v%s"`, [], { shell: true })
  const tag = 'v' + version()
  if (!git('tag', '--list', tag)) git('tag', '-a', tag, '-m', '發布 ' + tag)
  else if (git('rev-list', '-n', '1', tag) !== git('rev-parse', 'HEAD'))
    fail(`本機標籤 ${tag} 不在目前的提交上`)

  try {
    remote('push', '--atomic', 'origin', 'refs/heads/main', 'refs/tags/' + tag)
  } catch (err) {
    console.error(String(err.stderr || err.message).trim())
    fail(`推送失敗，本機已保留 ${tag}。排除問題後執行 npm run release (不帶版本) 即可重試`)
  }
  console.log(`已推送 ${tag}。測試通過後會自動發布。`)
  console.log('進度: ' + run('gh', ['repo', 'view', '--json', 'url', '--jq', '.url']) + '/actions')
} catch (err) {
  fail(err.code === 'ENOENT' ? `找不到 ${err.path} 指令` : String(err.stderr || err.message).trim())
}
