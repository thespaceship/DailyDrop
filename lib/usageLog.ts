import { sbInsert } from './supabase'

import type { UsageProvider, UsageService } from './usageLabels'

export { SERVICE_LABELS } from './usageLabels'
export type { UsageProvider, UsageService } from './usageLabels'

/**
 * Logs one cost-incurring API call for the admin usage panel. Never throws —
 * a logging failure should not break the feature that triggered it. Costs
 * are aggregated globally across all accounts (this is a real-dollar
 * operating-cost view for the app owner, not a per-user metric).
 */
export async function logApiUsage(
  owner: string | null,
  service: UsageService,
  provider: UsageProvider,
  cost: number
): Promise<void> {
  try {
    await sbInsert('api_usage_log', {
      owner: owner || 'unknown',
      service,
      provider,
      cost,
    })
  } catch (err) {
    console.warn('Failed to log API usage:', err instanceof Error ? err.message : err)
  }
}
