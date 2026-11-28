export type SourceStatus = 'complete' | 'partial' | 'failed' | 'not_english'

/** Server's description of a saved source (never the full text). */
export interface SourceInfo {
  sourceId: string
  kind: 'youtube' | 'email' | 'article'
  title: string | null
  author: string | null
  publishedAt: string | null
  language: string | null
  charCount: number
  status: SourceStatus
  statusNote: string | null
  hasNotes: boolean
}

export interface VideoItem {
  url: string
  status: 'loading' | 'ready' | 'error'
  errorMsg?: string
  alreadyUsed?: boolean
  lastUsedAt?: string | null
  source?: SourceInfo
}

export interface EmailItem {
  id: string
  sender: string
  senderEmail: string
  subject: string
  time: string
  isNewsletter: boolean
}

export interface ArticleItem {
  url: string
  status: 'loading' | 'ready' | 'needs-paste' | 'error'
  errorMsg?: string
  title?: string | null
  source?: SourceInfo
}

export interface SourceReportItem {
  sourceId: string
  kind: 'youtube' | 'email' | 'article'
  title: string | null
  author: string | null
  status: SourceStatus
  statusNote: string | null
  charCount: number
  condensed: boolean
}

export interface Briefing {
  id: string
  created_at: string
  script: string
  summary?: string | null
  audio_url: string | null
  voice_style: string | null
  length: string | null
  host_name: string | null
  video_urls: string[] | null
  email_senders: string[] | null
}

export interface Thesis {
  id: string
  updated_at: string
  content: string
  version: number
}

export interface LibraryDocument {
  id: string
  created_at: string
  title: string
  summary: string | null
}

export interface UserSettings {
  persona: string
  hostName: string
  length: 'short' | 'medium' | 'long'
  voiceId: string
}

export type ListType = 'portfolio' | 'watchlist'

export interface WatchlistItem {
  id: string
  list_type: ListType
  ticker: string
  note: string | null
  percent_of_portfolio: number | null
  created_at: string
}

export type WatchlistSentiment = 'attractive' | 'monitor' | 'reducing' | 'exit'

export type StockOutlook = 'sell_strong' | 'sell' | 'neutral' | 'buy' | 'buy_strong'

export interface CuratedWatchlistItem {
  id: string
  ticker: string
  company_name: string | null
  sentiment: WatchlistSentiment | null
  rationale: string | null
  outlook_1m: StockOutlook | null
  outlook_6m: StockOutlook | null
  outlook_12m: StockOutlook | null
  first_seen_at: string
  last_seen_at: string
}

export interface FeedbackEntry {
  id: string
  message: string
  created_at: string
  userName: string
}
