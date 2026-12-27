import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/** 僅能存取本程式建立的檔案，不需讀取使用者的其他雲端硬碟內容。 */
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'

export type GoogleClient = { clientId: string; clientSecret: string }
export type GoogleTokens = { accessToken: string; refreshToken: string; expiresAt: number }

export class GoogleOAuthError extends Error {
  /** true 表示授權已失效，必須重新登入。false 表示可稍後重試。 */
  reauth: boolean
  constructor(message: string, reauth = false) {
    super(message)
    this.reauth = reauth
  }
}

/** 建置時由 scripts/build.mjs 寫入；直接執行原始碼時讀取環境變數。 */
export function googleClient(): GoogleClient | null {
  const clientId = (process.env.EHOME_GOOGLE_CLIENT_ID || '').trim()
  const clientSecret = (process.env.EHOME_GOOGLE_CLIENT_SECRET || '').trim()
  return clientId ? { clientId, clientSecret } : null
}

async function requestToken(client: GoogleClient, params: Record<string, string>, tokenUrl: string) {
  const body = new URLSearchParams({ client_id: client.clientId, ...params })
  if (client.clientSecret) body.set('client_secret', client.clientSecret)
  let res: Response
  try {
    res = await fetch(tokenUrl, { method: 'POST', body, signal: AbortSignal.timeout(30_000) })
  } catch (err) {
    throw new GoogleOAuthError(`無法連線至 Google 登入服務: ${err instanceof Error ? err.message : String(err)}`)
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || typeof json?.access_token !== 'string') {
    const code = typeof json?.error === 'string' ? json.error : String(res.status)
    throw new GoogleOAuthError(`Google 登入服務拒絕請求 (${code})`, res.status === 400 || res.status === 401)
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : '',
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
    scope: typeof json.scope === 'string' ? json.scope : '',
  }
}

export async function refreshGoogleToken(
  client: GoogleClient,
  refreshToken: string,
  tokenUrl = TOKEN_URL,
): Promise<GoogleTokens> {
  const t = await requestToken(client, { grant_type: 'refresh_token', refresh_token: refreshToken }, tokenUrl)
  return { accessToken: t.accessToken, refreshToken: t.refreshToken || refreshToken, expiresAt: t.expiresAt }
}

const page = (text: string) =>
  `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>My EHome</title><body style="font:16px system-ui;display:grid;place-items:center;min-height:90vh"><p>${text}</p></body></html>`

/** 開啟系統瀏覽器登入，並以本機 loopback 位址接收授權碼 (PKCE)。 */
export async function authorizeGoogle(opts: {
  client: GoogleClient
  openBrowser: (url: string) => Promise<unknown>
  signal?: AbortSignal
  timeoutMs?: number
  authUrl?: string
  tokenUrl?: string
}): Promise<GoogleTokens> {
  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(24).toString('base64url')
  let onCode!: (code: string) => void
  let onFail!: (err: Error) => void
  const codePromise = new Promise<string>((resolve, reject) => {
    onCode = resolve
    onFail = reject
  })
  // 失敗可能早於 await 發生，先掛上處理避免 unhandledRejection
  codePromise.catch(() => {})

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const reply = (status: number, text: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
      res.end(page(text))
    }
    // state 不符的請求不是這次登入發出的，忽略並繼續等候
    if (url.pathname !== '/' || url.searchParams.get('state') !== state) return reply(404, '無效的登入請求')
    const code = url.searchParams.get('code')
    if (code) {
      reply(200, '已收到 Google 授權，請回到 My EHome。可以關閉此分頁。')
      onCode(code)
    } else {
      reply(200, '未完成 Google 授權，請回到 My EHome 重試。')
      onFail(new GoogleOAuthError('已在瀏覽器取消 Google 授權'))
    }
  })
  const cancel = () => onFail(new GoogleOAuthError('已取消 Google 登入'))
  const timer = setTimeout(
    () => onFail(new GoogleOAuthError('等候 Google 登入逾時，請重試')),
    opts.timeoutMs ?? 5 * 60_000,
  )
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    opts.signal?.addEventListener('abort', cancel, { once: true })
    if (opts.signal?.aborted) cancel()
    else {
      const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const url = new URL(opts.authUrl ?? AUTH_URL)
      url.search = new URLSearchParams({
        client_id: opts.client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GOOGLE_DRIVE_SCOPE,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state,
        access_type: 'offline',
        prompt: 'consent select_account',
      }).toString()
      await opts.openBrowser(url.toString())
      const code = await codePromise
      const t = await requestToken(
        opts.client,
        { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri },
        opts.tokenUrl ?? TOKEN_URL,
      )
      if (!t.scope.split(' ').includes(GOOGLE_DRIVE_SCOPE)) {
        throw new GoogleOAuthError('未授予 Google Drive 權限，請重新登入並勾選雲端硬碟存取權')
      }
      if (!t.refreshToken) throw new GoogleOAuthError('Google 未提供長期登入憑證，請重新登入')
      return { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt }
    }
    return await (codePromise as Promise<never>)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', cancel)
    server.close()
  }
}
