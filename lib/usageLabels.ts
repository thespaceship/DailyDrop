// Client-safe labels for the admin cost panel (no database access here).

export type UsageService =
  | 'briefing_script'
  | 'thesis_update'
  | 'thesis_backfill'
  | 'library_summary'
  | 'curated_watchlist'
  | 'audio_narration'
  | 'source_notes'

export type UsageProvider = 'anthropic' | 'openai'

export const SERVICE_LABELS: Record<UsageService, string> = {
  briefing_script: 'Briefing Script',
  thesis_update: 'Thesis Update',
  thesis_backfill: 'Thesis Backfill',
  library_summary: 'Library Summary',
  curated_watchlist: 'Curated Watchlist',
  audio_narration: 'Audio Narration',
  source_notes: 'Long-Source Notes',
}
