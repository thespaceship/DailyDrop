// One-off, run by hand after explicit approval: add the merged draft as the
// next thesis version for the main account. Adds ONE new row; never edits or
// deletes earlier versions. Refuses to run if the latest version isn't the
// one the draft was built from (195), so it can't overwrite newer work.
import fs from 'node:fs'
import path from 'node:path'
import { ENV, WORK, mainOwner, sbSelect } from './lib.mjs'

const owner = await mainOwner()
const o = encodeURIComponent(owner)
const draft = fs.readFileSync(path.join(WORK, 'thesis', 'merged-thesis-DRAFT.md'), 'utf8').trim()
const [latest] = await sbSelect('investment_thesis', `owner=eq.${o}&select=version&order=version.desc&limit=1`)
if (!latest || latest.version !== 195) throw new Error(`Expected latest version 195, found ${latest?.version}. Nothing written.`)

const key = ENV.SUPABASE_SERVICE_ROLE_KEY
const res = await fetch(`${ENV.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/investment_thesis`, {
  method: 'POST',
  headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
  body: JSON.stringify({ owner, content: draft, version: 196, updated_at: new Date().toISOString() }),
})
if (!res.ok) throw new Error(`Insert failed: HTTP ${res.status} ${await res.text()}`)
const [row] = await res.json()
const all = await sbSelect('investment_thesis', `owner=eq.${o}&select=version&order=version.desc&limit=3`)
console.log(`Added version ${row.version} (${draft.split(/\s+/).length} words). Latest versions now: ${all.map(r => r.version).join(', ')}`)
