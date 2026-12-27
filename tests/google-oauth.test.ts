import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreService } from '../src/core.ts'
import { GOOGLE_DRIVE_SCOPE, authorizeGoogle } from '../src/google-oauth.ts'
import type { SyncConfig } from '../src/model.ts'

const client = { clientId: 'cid', clientSecret: 'sec' }

async function mockGoogle() {
  const state = {
    valid: 'at-1',
    account: 'user-a',
    refreshFails: false,
    scope: GOOGLE_DRIVE_SCOPE,
    tokenRequests: [] as URLSearchParams[],
  }
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    const path = new URL(req.url!, 'http://x').pathname
    if (path === '/token') {
      const p = new URLSearchParams(body)
      state.tokenRequests.push(p)
      if (p.get('grant_type') === 'authorization_code') {
        return send(200, { access_token: state.valid, refresh_token: 'rt', expires_in: 3600, scope: state.scope })
      }
      if (state.refreshFails) return send(400, { error: 'invalid_grant' })
      state.valid = 'at-2'
      return send(200, { access_token: 'at-2', expires_in: 3600 })
    }
    if (req.headers.authorization !== `Bearer ${state.valid}`) return send(401, {})
    if (path === '/drive/v3/about') {
      return send(200, { user: { permissionId: state.account, emailAddress: `${state.account}@example.com` } })
    }
    if (req.method === 'GET') return send(200, { files: [] })
    return send(200, { id: 'f1' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { state, url, close: () => new Promise<void>((r) => server.close(() => r())) }
}

test('Google 登入以 PKCE 與 loopback 取得憑證，並忽略 state 不符的請求', async () => {
  const g = await mockGoogle()
  try {
    let challenge = ''
    const tokens = await authorizeGoogle({
      client,
      tokenUrl: `${g.url}/token`,
      openBrowser: async (raw) => {
        const u = new URL(raw)
        assert.equal(u.searchParams.get('scope'), GOOGLE_DRIVE_SCOPE)
        challenge = u.searchParams.get('code_challenge')!
        const back = u.searchParams.get('redirect_uri')!
        assert.match(back, /^http:\/\/127\.0\.0\.1:\d+$/)
        assert.equal((await fetch(`${back}/?code=evil&state=wrong`)).status, 404)
        assert.equal((await fetch(`${back}/?code=good&state=${u.searchParams.get('state')}`)).status, 200)
      },
    })
    assert.equal(tokens.refreshToken, 'rt')
    const sent = g.state.tokenRequests[0]
    assert.equal(sent.get('code'), 'good')
    assert.equal(createHash('sha256').update(sent.get('code_verifier')!).digest('base64url'), challenge)
  } finally {
    await g.close()
  }
})

test('Google 登入可取消、逾時，拒絕授權或未授予 Drive 權限時回報錯誤', async () => {
  const g = await mockGoogle()
  const answer = (query: string) => async (raw: string) => {
    const u = new URL(raw).searchParams
    await fetch(`${u.get('redirect_uri')}/?${query}&state=${u.get('state')}`)
  }
  try {
    const ctrl = new AbortController()
    await assert.rejects(
      authorizeGoogle({ client, signal: ctrl.signal, openBrowser: async () => ctrl.abort() }),
      /已取消/,
    )
    await assert.rejects(authorizeGoogle({ client, timeoutMs: 20, openBrowser: async () => {} }), /逾時/)
    await assert.rejects(authorizeGoogle({ client, openBrowser: answer('error=access_denied') }), /取消 Google 授權/)
    g.state.scope = 'openid'
    await assert.rejects(
      authorizeGoogle({ client, tokenUrl: `${g.url}/token`, openBrowser: answer('code=x') }),
      /未授予/,
    )
  } finally {
    await g.close()
  }
})

test('核心自動換發 Google 憑證，換帳號不刪本機筆記，關閉同步刪除憑證', async () => {
  const g = await mockGoogle()
  const dir = mkdtempSync(join(tmpdir(), 'ehome-gauth-'))
  const saved = process.env.EHOME_GOOGLE_CLIENT_ID
  process.env.EHOME_GOOGLE_CLIENT_ID = 'cid'
  const core = new CoreService(dir, { watchExternal: false })
  const authFile = join(dir, '.local', 'gdrive-auth.json')
  try {
    core.syncEngine.googleEndpoints = { tokenUrl: `${g.url}/token`, apiBaseUrl: g.url }
    const login = () =>
      core.userSyncSetGDriveAuth({ accessToken: g.state.valid, refreshToken: 'rt', expiresAt: Date.now() + 3600_000 })
    const cfg: SyncConfig = {
      provider: 'gdrive',
      autoSync: false,
      paused: false,
      downloadMode: 'full',
      pinnedOfflineIds: [],
      plaintextAcknowledged: true,
      gdrive: { folderId: '', folderName: 'My EHome', apiBaseUrl: g.url },
    }
    await assert.rejects(core.userSyncPreview(cfg), /請先登入/)

    assert.equal((await login()).accountChanged, false)
    const summary = core.userSyncGetConfig()
    assert.equal(summary.gdriveAuth.accountName, 'user-a@example.com')
    assert.equal(JSON.stringify(summary).includes('at-1'), false, '畫面不應取得憑證')

    // 伺服器端提早作廢 at-1，應換發並重試
    g.state.valid = 'at-revoked'
    await core.userSyncConnect(cfg, 'merge')
    assert.equal(g.state.tokenRequests.filter((p) => p.get('grant_type') === 'refresh_token').length, 1)

    const before = core.userLoad().items.length
    assert.ok(before > 0)
    assert.equal((await login()).accountChanged, false)
    assert.equal(core.userSyncStatus().provider, 'gdrive')

    // 同帳號但遠端清單消失 (模擬伺服器永遠回傳空清單)，本機筆記必須保留
    await core.userSyncRun()
    assert.equal(core.userLoad().items.length, before)

    g.state.account = 'user-b'
    assert.equal((await login()).accountChanged, true)
    assert.equal(core.userSyncStatus().provider, 'none')
    await core.userSyncConnect(cfg, 'merge')
    assert.equal(core.userLoad().items.length, before)

    g.state.refreshFails = true
    g.state.valid = 'at-revoked'
    await assert.rejects(core.userSyncRun(), /重新登入/)

    core.userSyncDisconnect()
    assert.equal(existsSync(authFile), false)
  } finally {
    core.close()
    if (saved === undefined) delete process.env.EHOME_GOOGLE_CLIENT_ID
    else process.env.EHOME_GOOGLE_CLIENT_ID = saved
    rmSync(dir, { recursive: true, force: true })
    await g.close()
  }
})
