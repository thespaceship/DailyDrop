// One-time Gmail sign-in for the historical newsletter recovery.
// Read-only access (gmail.readonly). Run:  node scripts/history/gmail-signin.mjs
// then open the printed link, sign in, and allow. The refresh token is saved
// to history-work/gmail-token.json (git-ignored, on this computer only).
// Delete that file afterwards to remove the access from this computer; you
// can also revoke it any time at https://myaccount.google.com/permissions
import http from 'node:http'
import path from 'node:path'
import { ENV, WORK, writeJson } from './lib.mjs'

const PORT = 3005
const REDIRECT = `http://localhost:${PORT}/oauth2callback`
if (!ENV.GOOGLE_CLIENT_ID || !ENV.GOOGLE_CLIENT_SECRET) {
  console.error('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are missing from .env.local')
  process.exit(1)
}

const params = new URLSearchParams({
  client_id: ENV.GOOGLE_CLIENT_ID,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: 'https://www.googleapis.com/auth/gmail.readonly',
  access_type: 'offline',
  prompt: 'consent',
})
console.log(`\nOpen this link in your browser and sign in with the Gmail account the app reads:\n\nhttps://accounts.google.com/o/oauth2/v2/auth?${params}\n`)

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT)
  if (url.pathname !== '/oauth2callback') {
    res.writeHead(404).end()
    return
  }
  const code = url.searchParams.get('code')
  if (!code) {
    res.end('Sign-in was cancelled or failed. You can close this tab and run the script again.')
    server.close()
    return
  }
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: ENV.GOOGLE_CLIENT_ID,
      client_secret: ENV.GOOGLE_CLIENT_SECRET,
      redirect_uri: REDIRECT,
      grant_type: 'authorization_code',
    }),
  })
  const data = await tokenRes.json()
  if (!data.refresh_token) {
    res.end('Google did not return a long-lived token. Close this tab and run the script again.')
    console.error('No refresh token returned:', data.error || '')
    server.close()
    return
  }
  writeJson(path.join(WORK, 'gmail-token.json'), { refresh_token: data.refresh_token, scope: data.scope, savedAt: new Date().toISOString() })
  res.end('Done — read-only Gmail access saved on this computer. You can close this tab.')
  console.log('Saved read-only Gmail access. You can close the browser tab.')
  server.close()
})
server.listen(PORT, () => console.log(`Waiting for the sign-in to finish (listening on ${REDIRECT})...`))
