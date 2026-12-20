import type { ProviderInfo } from "./types.ts"

export type ProviderSort =
  | "name"
  | "input"
  | "output"
  | "cache"
  | "effective"
  | "hit"
  | "latency"
  | "throughput"

export type PriceKey = "promptPrice" | "completionPrice" | "cacheReadPrice"
export type StatKey = PriceKey | "effectivePrice" | "cacheHitRate"
export type PriceExtreme = "cheapest" | "most-expensive" | undefined

export const providerSortOptions: ReadonlyArray<{ value: ProviderSort; label: string }> = [
  { value: "name", label: "Provider name" },
  { value: "effective", label: "Effective price" },
  { value: "input", label: "Input price" },
  { value: "output", label: "Output price" },
  { value: "cache", label: "Cache read price" },
  { value: "hit", label: "Cache hit rate" },
  { value: "latency", label: "Latency" },
  { value: "throughput", label: "Throughput" },
]

export function providerSortLabel(sort: ProviderSort): string {
  return providerSortOptions.find((option) => option.value === sort)?.label ?? providerSortOptions[0].label
}

export function nextProviderSort(sort: ProviderSort): ProviderSort {
  const index = providerSortOptions.findIndex((option) => option.value === sort)
  return providerSortOptions[(index + 1 + providerSortOptions.length) % providerSortOptions.length].value
}

function numeric(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined
  const result = typeof value === "string" && value.trim() === "" ? Number.NaN : Number(value)
  return Number.isFinite(result) ? result : undefined
}

// Default direction per field: cheapest prices, highest cache hit rate,
// lowest latency, highest throughput first. `reverse` flips it; missing
// values always sort last.
const sortKey: Record<Exclude<ProviderSort, "name">, { key: keyof ProviderInfo; direction: 1 | -1 }> = {
  input: { key: "promptPrice", direction: 1 },
  output: { key: "completionPrice", direction: 1 },
  cache: { key: "cacheReadPrice", direction: 1 },
  effective: { key: "effectivePrice", direction: 1 },
  hit: { key: "cacheHitRate", direction: -1 },
  latency: { key: "latency", direction: 1 },
  throughput: { key: "throughput", direction: -1 },
}

export function sortProviders(providers: ProviderInfo[], sort: ProviderSort, reverse = false): ProviderInfo[] {
  const result = [...providers]
  if (sort === "name") {
    return result.sort((a, b) => a.name.localeCompare(b.name) * (reverse ? -1 : 1))
  }
  const { key, direction } = sortKey[sort]
  const sign = (reverse ? -direction : direction) as 1 | -1
  return result.sort((a, b) => {
    const left = numeric(a[key] as string | number | null | undefined)
    const right = numeric(b[key] as string | number | null | undefined)
    if (left === undefined && right === undefined) return a.name.localeCompare(b.name)
    if (left === undefined) return 1
    if (right === undefined) return -1
    return (left - right) * sign || a.name.localeCompare(b.name)
  })
}

export type PriceExtremes = Record<StatKey, { min?: number; max?: number }>

export function priceExtremes(providers: ProviderInfo[]): PriceExtremes {
  const result: PriceExtremes = { promptPrice: {}, completionPrice: {}, cacheReadPrice: {}, effectivePrice: {}, cacheHitRate: {} }
  for (const key of Object.keys(result) as StatKey[]) {
    const values = providers.map((provider) => numeric(provider[key])).filter((value): value is number => value !== undefined)
    if (values.length === 0) continue
    result[key] = { min: Math.min(...values), max: Math.max(...values) }
  }
  return result
}

export function priceExtreme(
  provider: ProviderInfo,
  key: StatKey,
  extremes: PriceExtremes,
  higherIsBetter = false,
): PriceExtreme {
  const value = numeric(provider[key])
  const { min, max } = extremes[key]
  if (value === undefined || min === undefined || max === undefined || min === max) return undefined
  if (value === min) return higherIsBetter ? "most-expensive" : "cheapest"
  if (value === max) return higherIsBetter ? "cheapest" : "most-expensive"
  return undefined
}
