import assert from "node:assert/strict"
import test from "node:test"
import { nextProviderSort, priceExtreme, priceExtremes, providerSortLabel, sortProviders } from "../src/providers.ts"
import type { ProviderSort } from "../src/providers.ts"
import type { ProviderInfo } from "../src/types.ts"

const provider = (name: string, values: Partial<ProviderInfo> = {}): ProviderInfo => ({
  slug: name.toLowerCase(),
  name,
  endpointTag: name.toLowerCase(),
  variantCount: 1,
  ...values,
})

const providers = [
  provider("A", { promptPrice: "1", completionPrice: "9", latency: 300, throughput: 10 }),
  provider("B", { promptPrice: "2", completionPrice: "3", cacheReadPrice: "0.2", latency: 100, throughput: 30 }),
  provider("C", { promptPrice: "3", completionPrice: "6", cacheReadPrice: "0.1", latency: 200, throughput: 20 }),
]

const names = (sort: ProviderSort, reverse = false) => sortProviders(providers, sort, reverse).map((item) => item.name)

test("sorts by every field in its default direction without mutating the normal list", () => {
  const original = providers.map((item) => item.name)
  assert.deepEqual(names("name"), ["A", "B", "C"])
  assert.deepEqual(names("input"), ["A", "B", "C"])
  assert.deepEqual(names("output"), ["B", "C", "A"])
  assert.deepEqual(names("cache"), ["C", "B", "A"])
  assert.deepEqual(names("latency"), ["B", "C", "A"])
  assert.deepEqual(names("throughput"), ["B", "C", "A"])
  assert.deepEqual(providers.map((item) => item.name), original)
})

test("marks highest cache hit rate green and lowest red", () => {
  const items = [
    provider("A", { cacheHitRate: 0.2 }),
    provider("B", { cacheHitRate: 0.9 }),
    provider("C", { cacheHitRate: 0.5 }),
  ]
  const extremes = priceExtremes(items)
  assert.equal(priceExtreme(items[1], "cacheHitRate", extremes, true), "cheapest")
  assert.equal(priceExtreme(items[0], "cacheHitRate", extremes, true), "most-expensive")
  assert.equal(priceExtreme(items[2], "cacheHitRate", extremes, true), undefined)
  assert.equal(priceExtreme(provider("Missing"), "cacheHitRate", extremes, true), undefined)
})

test("sorts by cache hit rate, highest first, with reverse flipping it", () => {
  const items = [
    provider("A", { cacheHitRate: 0.2 }),
    provider("B", { cacheHitRate: 0.9 }),
    provider("C", { cacheHitRate: 0.5 }),
  ]
  assert.deepEqual(sortProviders(items, "hit").map((item) => item.name), ["B", "C", "A"])
  assert.deepEqual(sortProviders(items, "hit", true).map((item) => item.name), ["A", "C", "B"])
  assert.equal(sortProviders([provider("Missing"), ...items], "hit").at(-1)?.name, "Missing")
  assert.equal(sortProviders([provider("Missing"), ...items], "hit", true).at(-1)?.name, "Missing")
})

test("sorts by effective price in both directions", () => {
  const items = [
    provider("A", { effectivePrice: 3 }),
    provider("B", { effectivePrice: 1 }),
    provider("C", { effectivePrice: 2 }),
  ]
  assert.deepEqual(sortProviders(items, "effective").map((item) => item.name), ["B", "C", "A"])
  assert.deepEqual(sortProviders(items, "effective", true).map((item) => item.name), ["A", "C", "B"])
  assert.equal(sortProviders([provider("Missing"), ...items], "effective").at(-1)?.name, "Missing")
})

test("reverses every field direction", () => {
  assert.deepEqual(names("name", true), ["C", "B", "A"])
  assert.deepEqual(names("input", true), ["C", "B", "A"])
  assert.deepEqual(names("output", true), ["A", "C", "B"])
  assert.deepEqual(names("cache", true), ["B", "C", "A"])
  assert.deepEqual(names("effective", true), ["A", "B", "C"])
  assert.deepEqual(names("latency", true), ["A", "C", "B"])
  assert.deepEqual(names("throughput", true), ["A", "C", "B"])
})

test("keeps missing values last in both sort directions", () => {
  const items = [provider("Missing"), ...providers]
  for (const sort of ["input", "output", "cache", "effective", "hit", "latency", "throughput"] as const) {
    assert.equal(sortProviders(items, sort, false).at(-1)?.name, "Missing")
    assert.equal(sortProviders(items, sort, true).at(-1)?.name, "Missing")
  }
})

test("marks cheapest and most expensive prices independently", () => {
  const extremes = priceExtremes(providers)
  assert.equal(priceExtreme(providers[0], "promptPrice", extremes), "cheapest")
  assert.equal(priceExtreme(providers[2], "promptPrice", extremes), "most-expensive")
  assert.equal(priceExtreme(providers[1], "promptPrice", extremes), undefined)
  assert.equal(priceExtreme(providers[1], "completionPrice", extremes), "cheapest")
  assert.equal(priceExtreme(providers[0], "completionPrice", extremes), "most-expensive")
  assert.equal(priceExtreme(providers[2], "cacheReadPrice", extremes), "cheapest")
  assert.equal(priceExtreme(providers[1], "cacheReadPrice", extremes), "most-expensive")
  assert.equal(priceExtreme(providers[0], "cacheReadPrice", extremes), undefined)
})

test("marks cheapest and most expensive effective prices", () => {
  const items = [
    provider("A", { effectivePrice: 2 }),
    provider("B", { effectivePrice: 0.5 }),
    provider("C", { effectivePrice: 1 }),
  ]
  const extremes = priceExtremes(items)
  assert.equal(priceExtreme(items[1], "effectivePrice", extremes), "cheapest")
  assert.equal(priceExtreme(items[0], "effectivePrice", extremes), "most-expensive")
  assert.equal(priceExtreme(items[2], "effectivePrice", extremes), undefined)
  assert.equal(priceExtreme(provider("Missing"), "effectivePrice", extremes), undefined)
})

test("does not highlight equal or unavailable prices", () => {
  const items = [provider("A", { promptPrice: "1" }), provider("B", { promptPrice: "1" })]
  const extremes = priceExtremes(items)
  assert.equal(priceExtreme(items[0], "promptPrice", extremes), undefined)
  assert.equal(priceExtreme(items[1], "promptPrice", extremes), undefined)
  assert.equal(priceExtreme(items[0], "cacheReadPrice", extremes), undefined)
})

test("cycles through all sorting fields and back to provider name", () => {
  let sort: ProviderSort = "name"
  for (let index = 0; index < 7; index++) sort = nextProviderSort(sort)
  assert.equal(sort, "throughput")
  assert.equal(nextProviderSort(sort), "name")
  assert.equal(providerSortLabel("input"), "Input price")
  assert.equal(providerSortLabel("effective"), "Effective price")
  assert.equal(providerSortLabel("hit"), "Cache hit rate")
})
