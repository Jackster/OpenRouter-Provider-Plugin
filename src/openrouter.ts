import { endpointUrl, normalizeModelID } from "./model.ts"
import type { OpenRouterEndpoint, ProviderInfo } from "./types.ts"

export function providerSlug(tag: string): string {
  return tag.split("/", 1)[0]
}

function representative(endpoints: OpenRouterEndpoint[], slug: string): OpenRouterEndpoint {
  return [...endpoints].sort((a, b) => {
    const score = (endpoint: OpenRouterEndpoint) => {
      let value = endpoint.tag === slug ? 0 : endpoint.service_tier == null || endpoint.service_tier === "default" ? 1 : 2
      if (endpoint.status !== undefined && endpoint.status !== 0) value += 10
      return value
    }
    return score(a) - score(b)
  })[0]
}

function firstMetric<K extends keyof OpenRouterEndpoint>(
  endpoints: OpenRouterEndpoint[],
  key: K,
): OpenRouterEndpoint[K] | undefined {
  return endpoints.find((endpoint) => endpoint[key] != null)?.[key]
}

/** Group region and service-tier endpoints into the provider slugs OpenRouter can route to. */
export function groupProviders(endpoints: OpenRouterEndpoint[]): ProviderInfo[] {
  const groups = new Map<string, OpenRouterEndpoint[]>()
  for (const endpoint of endpoints) {
    if (!endpoint || typeof endpoint.tag !== "string" || !endpoint.tag) continue
    const slug = providerSlug(endpoint.tag)
    const group = groups.get(slug) ?? []
    group.push(endpoint)
    groups.set(slug, group)
  }

  return [...groups.entries()].map(([slug, group]) => {
    const endpoint = representative(group, slug)
    const scalar = (value: unknown): number | undefined => {
      if (typeof value === "number" && Number.isFinite(value)) return value
      if (typeof value === "object" && value !== null && "p50" in value) {
        const p50 = value.p50
        if (typeof p50 === "number" && Number.isFinite(p50)) return p50
      }
      return undefined
    }
    const provider: ProviderInfo = {
      slug,
      name: endpoint.provider_name || endpoint.name.split("|", 1)[0].trim() || slug,
      endpointTag: endpoint.tag,
      variantCount: group.length,
      status: endpoint.status,
      quantization: endpoint.quantization,
      promptPrice: endpoint.pricing?.prompt ?? undefined,
      completionPrice: endpoint.pricing?.completion ?? undefined,
      cacheReadPrice: endpoint.pricing?.input_cache_read ?? undefined,
      uptime30m: endpoint.uptime_last_30m ?? firstMetric(group, "uptime_last_30m"),
      uptime1d: endpoint.uptime_last_1d ?? firstMetric(group, "uptime_last_1d"),
      latency: scalar(endpoint.latency_last_30m ?? firstMetric(group, "latency_last_30m")),
      throughput: scalar(endpoint.throughput_last_30m ?? firstMetric(group, "throughput_last_30m")),
    }
    // JSON-schema RPC validation treats present undefined properties as invalid.
    return Object.fromEntries(Object.entries(provider).filter(([, value]) => value !== undefined)) as ProviderInfo
  }).sort((a, b) => a.name.localeCompare(b.name))
}

const STATS_BASE = "https://openrouter.ai/api/frontend/v1/public/stats"
export const EFFECTIVE_PRICING_TTL_MS = 10 * 60 * 1000
/** Input:output token ratio assumed when the model has no activity data (roughly 91% input). */
export const DEFAULT_INPUT_OUTPUT_RATIO = 10

export interface EffectivePricingStats {
  effectivePrice?: number
  cacheHitRate?: number
}

interface CachedEffectivePricing {
  expiresAt: number
  pricing: Map<string, EffectivePricingStats>
}

const effectivePricingCache = new Map<string, CachedEffectivePricing>()

export function clearEffectivePricingCache(): void {
  effectivePricingCache.clear()
}

/** Site API query for a model: free models use variant=free, others standard on the base slug. */
export function effectivePricingQuery(modelID: string): { permaslug: string; variant: "standard" | "free" } {
  const normalized = normalizeModelID(modelID)
  if (normalized.toLowerCase().endsWith(":free")) {
    return { permaslug: normalized.slice(0, -":free".length), variant: "free" }
  }
  return { permaslug: normalized, variant: "standard" }
}

export interface EffectivePricingSummary {
  providerSlug: string
  effectiveInputPrice?: number
  effectiveOutputPrice?: number
  cacheHitRate?: number
  totalTokens?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function weightedAverage(items: Array<{ value?: number; weight?: number }>): number | undefined {
  let weighted = 0
  let weights = 0
  let plain = 0
  let count = 0
  for (const item of items) {
    if (item.value === undefined) continue
    plain += item.value
    count += 1
    const weight = item.weight !== undefined && item.weight > 0 ? item.weight : 0
    weighted += item.value * weight
    weights += weight
  }
  if (count === 0) return undefined
  return weights > 0 ? weighted / weights : plain / count
}

/**
 * Aggregate OpenRouter's per-endpoint effective pricing into the plugin's
 * provider slugs, weighted by traffic, and blend input/output with the
 * model's typical token ratio.
 */
export function aggregateEffectivePricing(
  summaries: EffectivePricingSummary[],
  inputOutputRatio: number,
): Map<string, EffectivePricingStats> {
  const groups = new Map<string, EffectivePricingSummary[]>()
  for (const summary of summaries) {
    if (!summary || typeof summary.providerSlug !== "string" || !summary.providerSlug) continue
    const group = groups.get(summary.providerSlug) ?? []
    group.push(summary)
    groups.set(summary.providerSlug, group)
  }
  const ratio = Number.isFinite(inputOutputRatio) && inputOutputRatio > 0 ? inputOutputRatio : DEFAULT_INPUT_OUTPUT_RATIO
  const result = new Map<string, EffectivePricingStats>()
  for (const [slug, group] of groups) {
    const item = (value: number | undefined, tokens: number | undefined) => ({ value, weight: tokens })
    const input = weightedAverage(group.map((entry) => item(entry.effectiveInputPrice, entry.totalTokens)))
    const output = weightedAverage(group.map((entry) => item(entry.effectiveOutputPrice, entry.totalTokens)))
    const cacheHitRate = weightedAverage(group.map((entry) => item(entry.cacheHitRate, entry.totalTokens)))
    const stats: EffectivePricingStats = {}
    if (input !== undefined && output !== undefined) {
      stats.effectivePrice = (ratio * input + output) / (ratio + 1)
    }
    if (cacheHitRate !== undefined) stats.cacheHitRate = cacheHitRate
    if (Object.keys(stats).length > 0) result.set(slug, stats)
  }
  return result
}

/** Prompt:completion token ratio from model-activity daily rows, when available. */
export function inputOutputRatio(analytics: unknown): number | undefined {
  if (!Array.isArray(analytics)) return undefined
  let prompt = 0
  let completion = 0
  for (const row of analytics) {
    if (!row || typeof row !== "object") continue
    const promptTokens = finiteNumber((row as { total_prompt_tokens?: unknown }).total_prompt_tokens)
    const completionTokens = finiteNumber((row as { total_completion_tokens?: unknown }).total_completion_tokens)
    if (promptTokens !== undefined && promptTokens > 0) prompt += promptTokens
    if (completionTokens !== undefined && completionTokens > 0) completion += completionTokens
  }
  if (prompt <= 0 || completion <= 0) return undefined
  const ratio = prompt / completion
  return Number.isFinite(ratio) && ratio > 0 ? ratio : undefined
}

async function fetchStatsJson(request: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const response = await request(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`OpenRouter stats API returned HTTP ${response.status}`)
  return response.json()
}

export interface FetchEffectivePricingOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /** Drop the cached stats for this model and refetch (Reload button). */
  refresh?: boolean
  now?: number
}

export async function fetchEffectivePricing(
  modelID: string,
  options: FetchEffectivePricingOptions = {},
): Promise<Map<string, EffectivePricingStats>> {
  const normalized = normalizeModelID(modelID)
  const cached = effectivePricingCache.get(normalized)
  const now = options.now ?? Date.now()
  if (!options.refresh && cached && cached.expiresAt > now) return cached.pricing
  const request = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  const { permaslug, variant } = effectivePricingQuery(normalized)
  const query = `permaslug=${encodeURIComponent(permaslug)}&variant=${encodeURIComponent(variant)}`
  try {
    const [pricingPayload, activityPayload] = await Promise.all([
      fetchStatsJson(request, `${STATS_BASE}/effective-pricing?${query}`, timeoutMs) as Promise<{
        data?: { providerSummaries?: unknown }
      }>,
      fetchStatsJson(request, `${STATS_BASE}/model-activity?${query}`, timeoutMs).catch(() => undefined) as Promise<{
        data?: { analytics?: unknown }
      } | undefined>,
    ])
    const rawSummaries = pricingPayload?.data?.providerSummaries
    const summaries: EffectivePricingSummary[] = Array.isArray(rawSummaries)
      ? rawSummaries.flatMap((raw): EffectivePricingSummary[] => {
          if (!raw || typeof raw !== "object") return []
          const entry = raw as Record<string, unknown>
          if (typeof entry.providerSlug !== "string" || !entry.providerSlug) return []
          return [{
            providerSlug: entry.providerSlug,
            effectiveInputPrice: finiteNumber(entry.effectiveInputPrice),
            effectiveOutputPrice: finiteNumber(entry.effectiveOutputPrice),
            cacheHitRate: finiteNumber(entry.cacheHitRate),
            totalTokens: finiteNumber(entry.totalTokens),
          }]
        })
      : []
    const ratio = inputOutputRatio(activityPayload?.data?.analytics) ?? DEFAULT_INPUT_OUTPUT_RATIO
    const pricing = aggregateEffectivePricing(summaries, ratio)
    effectivePricingCache.set(normalized, { expiresAt: now + EFFECTIVE_PRICING_TTL_MS, pricing })
    return pricing
  } catch (error) {
    if (cached) return cached.pricing
    throw error
  }
}

export interface FetchProvidersOptions {
  apiKey?: string
  baseUrl?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** Drop cached effective pricing for this model (Reload button). */
  refreshPricing?: boolean
}

export async function fetchProviders(modelID: string, options: FetchProvidersOptions = {}): Promise<ProviderInfo[]> {
  const request = options.fetchImpl ?? fetch
  const response = await request(endpointUrl(modelID, options.baseUrl), {
    headers: {
      Accept: "application/json",
      ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  })
  if (!response.ok) throw new Error(`OpenRouter endpoints API returned HTTP ${response.status}`)
  const payload = await response.json() as { data?: { endpoints?: OpenRouterEndpoint[] } }
  if (!Array.isArray(payload.data?.endpoints)) throw new Error("OpenRouter returned an invalid endpoints response")
  const providers = groupProviders(payload.data.endpoints)
  if (providers.length === 0) return providers

  let pricing: Map<string, EffectivePricingStats> | undefined
  try {
    pricing = await fetchEffectivePricing(modelID, {
      fetchImpl: request,
      timeoutMs: options.timeoutMs,
      refresh: options.refreshPricing,
    })
  } catch {
    pricing = undefined
  }
  if (!pricing || pricing.size === 0) return providers
  return providers.map((provider) => {
    const stats = pricing?.get(provider.slug)
    if (!stats) return provider
    return {
      ...provider,
      ...(stats.effectivePrice !== undefined ? { effectivePrice: stats.effectivePrice } : {}),
      ...(stats.cacheHitRate !== undefined ? { cacheHitRate: stats.cacheHitRate } : {}),
    }
  })
}
