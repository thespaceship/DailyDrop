export const CLAUDE_MODEL = 'claude-sonnet-5-5'

export const DEFAULT_VOICE_ID = 'onyx'

/**
 * Most source text sent to Claude in one request (~375k tokens). Above this,
 * the largest sources are first condensed into detailed notes that cover all
 * of their text — nothing is ever cut off. Shared by the browser (to decide
 * when to condense) and the server (to enforce it).
 */
export const SINGLE_PASS_MAX_CHARS = 1_500_000

export interface Voice {
  id: string
  name: string
}

export const OPENAI_VOICES: Voice[] = [
  { id: 'onyx', name: 'Onyx — deep, authoritative male' },
  { id: 'ash', name: 'Ash — calm, measured' },
  { id: 'echo', name: 'Echo — smooth male' },
  { id: 'fable', name: 'Fable — expressive male' },
  { id: 'sage', name: 'Sage — thoughtful, clear' },
  { id: 'alloy', name: 'Alloy — neutral, balanced' },
  { id: 'nova', name: 'Nova — warm, natural female' },
  { id: 'shimmer', name: 'Shimmer — clear, bright female' },
  { id: 'coral', name: 'Coral — warm, friendly female' },
]

export const VOICE_IDS = new Set(OPENAI_VOICES.map(v => v.id))

export const DEFAULT_PERSONA =
  'You are a seasoned financial analyst with 30 years of Wall Street experience. ' +
  'Interpret all information through the lens of market impact and investment opportunity. ' +
  'Give your own analytical take on what this means for investors. ' +
  'Identify trends, risks, and opportunities. ' +
  'Speak with calm authority and get directly to the insights.'

/** The editable portion of the thesis-update instructions — shown to and adjustable by the user in the Thesis tab. */
export const DEFAULT_THESIS_PROMPT = `- Build on and refine previous positions, not replace them
- Note where conviction has increased or decreased
- Track emerging themes across multiple days
- Maintain a clear current market outlook
- Include specific sector and asset class views
- Be written as a professional investment memo, not a list`

export type BriefingLength = 'short' | 'medium' | 'long'

export const LENGTH_TARGETS: Record<BriefingLength, string> = {
  short: '2800-3000',
  medium: '4200-4500',
  long: '5700-5900',
}

// Ceilings on what Claude writes for a briefing. Sonnet 5.5's hidden thinking
// counts toward this too, so these leave generous room above the script itself.
export const LENGTH_MAX_TOKENS: Record<BriefingLength, number> = {
  short: 24000,
  medium: 28000,
  long: 32000,
}

/** Section markers Claude emits in scripts. Rendered as headers in the UI, stripped before TTS. */
export const SECTION_MARKER_PATTERN = /^\[[A-Z][A-Z\s/+-]*\]$/
