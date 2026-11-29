// Generic Message Batches runner (half price) with a spending cap, used by the
// newsletter, scoring and comparison steps.
import { ENV, fetchRetry, readJson, record, sleep, spent, writeJson } from './lib.mjs'

const BATCH_API = 'https://api.anthropic.com/v1/messages/batches'
const BATCH_PRICE = { input: 1 / 1e6, output: 5 / 1e6 } // Sonnet 5.5 at half price
const headers = () => ({ 'content-type': 'application/json', 'x-api-key': ENV.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' })

/**
 * Run requests [{custom_id, params}] in chunks. `estimateUsd(request)` gives a
 * cautious per-request estimate; a chunk is sent only if
 * spent + running estimates + this chunk's estimate <= capUsd.
 * Progress lives in `stateFile`, so a rerun resumes without resending.
 * Returns { results: {custom_id: parsedJson}, failed: [custom_id], stoppedAtCap }.
 */
export async function runBatches({ job, capUsd, requests, estimateUsd, stateFile, chunkSize = 500 }) {
  const st = readJson(stateFile, { results: {}, batches: [], attempts: {} })
  const save = () => writeJson(stateFile, st)
  let stoppedAtCap = false
  for (;;) {
    for (const b of st.batches.filter(x => x.status === 'running')) {
      const info = await (await fetchRetry(`${BATCH_API}/${b.id}`, { headers: headers() })).json()
      if (info.processing_status !== 'ended') continue
      const text = await (await fetchRetry(info.results_url, { headers: headers() })).text()
      let cost = 0
      for (const line of text.split('\n').filter(Boolean)) {
        const r = JSON.parse(line)
        if (r.result.type !== 'succeeded') continue
        const m = r.result.message
        cost += (m.usage?.input_tokens || 0) * BATCH_PRICE.input + (m.usage?.output_tokens || 0) * BATCH_PRICE.output
        if (m.stop_reason !== 'end_turn') continue
        try {
          st.results[r.custom_id] = JSON.parse(m.content.filter(c => c.type === 'text').map(c => c.text).join(''))
        } catch {
          // left out of results → retried (up to 3 attempts)
        }
      }
      record({ job, kind: 'claude-batch', label: b.id, cost })
      b.status = 'done'
      b.actual = cost
      save()
      console.log(`[${job}] collected ${b.id}: $${cost.toFixed(2)} (est $${b.estimate.toFixed(2)}); spent $${spent(job).toFixed(2)} / $${capUsd}`)
    }

    const running = st.batches.filter(x => x.status === 'running')
    const inFlight = new Set(running.flatMap(x => x.ids))
    const todo = requests.filter(r => !st.results[r.custom_id] && !inFlight.has(r.custom_id) && (st.attempts[r.custom_id] || 0) < 3)
    if (todo.length && running.length < 3 && !stoppedAtCap) {
      const chunk = todo.slice(0, chunkSize)
      const est = chunk.reduce((s, r) => s + estimateUsd(r), 0)
      const pending = running.reduce((s, x) => s + x.estimate, 0)
      if (spent(job) + pending + est > capUsd) {
        if (running.length === 0) {
          stoppedAtCap = true
          console.log(`[${job}] stopping at the $${capUsd} cap: spent $${spent(job).toFixed(2)}, next chunk ~$${est.toFixed(2)}`)
        }
      } else {
        const body = chunk.map(r => ({
          custom_id: r.custom_id,
          params: {
            ...r.params,
            messages: r.params.messages.map(m => ({ ...m, content: typeof m.content === 'string' ? m.content.toWellFormed() : m.content })),
          },
        }))
        const res = await fetchRetry(BATCH_API, { method: 'POST', headers: headers(), body: JSON.stringify({ requests: body }) })
        const data = await res.json()
        if (!res.ok) throw new Error(`Batch submit failed: ${data.error?.message || res.status}`)
        for (const r of chunk) st.attempts[r.custom_id] = (st.attempts[r.custom_id] || 0) + 1
        st.batches.push({ id: data.id, ids: chunk.map(r => r.custom_id), estimate: est, status: 'running' })
        save()
        console.log(`[${job}] sent ${data.id}: ${chunk.length} requests, est $${est.toFixed(2)}`)
        continue
      }
    }
    if (st.batches.every(x => x.status !== 'running') && (todo.length === 0 || stoppedAtCap)) break
    await sleep(30_000)
  }
  return {
    results: st.results,
    failed: requests.filter(r => !st.results[r.custom_id]).map(r => r.custom_id),
    stoppedAtCap,
  }
}
