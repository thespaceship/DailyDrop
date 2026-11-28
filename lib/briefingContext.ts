import { sbTrySelect } from './supabase'
import { cleanSourceIds, loadBriefingSources } from './sources'
import { formatSources, planSources } from './sourcePrompt'

// SERVER-ONLY. Builds "today's material" for the thesis update and the
// curated watchlist from the briefing's actual saved sources, not just the
// short summary at the end of the briefing.

export interface BriefingMaterial {
  text: string
  usedSources: boolean
  sourceCount: number
}

export async function briefingMaterial(
  owner: string,
  briefingId: unknown,
  fallbackInsights: string
): Promise<BriefingMaterial> {
  const [id] = cleanSourceIds([briefingId])
  if (!id) return { text: fallbackInsights, usedSources: false, sourceCount: 0 }

  const [briefing] = await sbTrySelect<{ summary: string | null; script: string }>(
    'briefings',
    `id=eq.${id}&owner=eq.${encodeURIComponent(owner)}&select=summary,script&limit=1`
  )
  const sources = await loadBriefingSources(owner, id).catch(() => [])
  const plan = planSources(sources)
  if (!briefing || sources.length === 0 || !plan.fits) {
    return { text: fallbackInsights, usedSources: false, sourceCount: 0 }
  }

  const text = `TODAY'S BRIEFING SUMMARY (the analyst's own take, written from the sources below):
${briefing.summary || briefing.script}

TODAY'S SOURCES (the primary evidence — rely on these over the summary where they differ):
${formatSources(sources, plan)}`
  return { text, usedSources: true, sourceCount: sources.length }
}
