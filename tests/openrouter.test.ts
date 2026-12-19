import assert from "node:assert/strict"
import test from "node:test"
import {
  aggregateEffectivePricing,
  clearEffectivePricingCache,
  DEFAULT_INPUT_OUTPUT_RATIO,
  effectivePricingQuery,
  fetchEffectivePricing,
  fetchProviders,
  groupProviders,
  inputOutputRatio,
  providerSlug,
} from "../src/openrouter.ts"
import type { OpenRouterEndpoint } from "../src/types.ts"
import { formatEffectivePrice } from "../src/format.ts"

const endpoint = (values: Partial<OpenRouterEndpoint>): OpenRouterEndpoint => ({
  name: "Provider | model",
  provider_name: "Provider",
  tag: "provider",
  status: 0,
  pricing: { prompt: "0.000001", completion: "0.000002" },
  ...values,
})

test("extracts routable provider slugs", () => {
  assert.equal(providerSlug("azure/swedencentral"), "azure")
  assert.equal(providerSlug("anthropic"), "anthropic")
})

test("groups endpoint variants and preserves live metrics", () => {
  const providers = groupProviders([
    endpoint({ tag: "azure/global", provider_name: "Azure", pricing: { prompt: "0.000002", completion: "0.000004" } }),
    endpoint({
      tag: "azure", provider_name: "Azure", latency_last_30m: 800, throughput_last_30m: 42, uptime_last_30m: 99.9,
      pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.00000000441" },
    }),
    endpoint({ tag: "google-ai-studio/flex", provider_name: "Google AI Studio", service_tier: "flex" }),
  ])
  assert.equal(providers.length, 2)
  const azure = providers.find((item) => item.slug === "azure")!
  assert.equal(azure.endpointTag, "azure")
  assert.equal(azure.variantCount, 2)
  assert.equal(azure.cacheReadPrice, "0.00000000441")
  assert.equal(azure.latency, 800)
  assert.equal(azure.throughput, 42)
  assert.equal(azure.uptime30m, 99.9)
  assert.equal(providers.find((item) => item.slug === "google-ai-studio")?.endpointTag, "google-ai-studio/flex")
})

test("normalizes unavailable null prices for the RPC contract", () => {
  const [provider] = groupProviders([endpoint({
    pricing: { prompt: null, completion: null, input_cache_read: null },
  })])
  assert.equal("promptPrice" in provider, false)
  assert.equal("completionPrice" in provider, false)
  assert.equal("cacheReadPrice" in provider, false)
})

test("uses p50 latency and throughput from percentile metrics", () => {
  const [provider] = groupProviders([endpoint({
    latency_last_30m: { p50: 289, p90: 917.4 },
    throughput_last_30m: { p50: 370, p90: 157 },
  })])
  assert.equal(provider.latency, 289)
  assert.equal(provider.throughput, 370)
})

test("fetches with the existing key without persisting it", async () => {
  clearEffectivePricingCache()
  let seenUrl = ""
  let seenAuth = ""
  const fetchImpl = async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes("/api/v1/models/")) {
      seenUrl = url
      seenAuth = init?.headers?.Authorization
    } else {
      // Public stats endpoints are fetched without the API key.
      assert.equal(init?.headers?.Authorization, undefined)
    }
    return new Response(JSON.stringify({ data: { endpoints: [endpoint({})] } }), { status: 200 })
  }
  const providers = await fetchProviders("openai/gpt-5", { apiKey: "secret-test-key", fetchImpl: fetchImpl as typeof fetch })
  assert.equal(providers.length, 1)
  assert.ok(seenUrl.endsWith("/models/openai/gpt-5/endpoints"))
  assert.equal(seenAuth, "Bearer secret-test-key")
})

test("rejects unsuccessful endpoint responses", async () => {
  const fetchImpl = async () => new Response("no", { status: 503 })
  await assert.rejects(() => fetchProviders("openai/gpt-5", { fetchImpl: fetchImpl as typeof fetch }), /HTTP 503/)
})

test("derives effective pricing queries for standard and free models", () => {
  assert.deepEqual(effectivePricingQuery("openai/gpt-4.1"), { permaslug: "openai/gpt-4.1", variant: "standard" })
  assert.deepEqual(effectivePricingQuery("openrouter/scaledown/toolcall-fast:free"), { permaslug: "scaledown/toolcall-fast", variant: "free" })
  assert.deepEqual(effectivePricingQuery("deepseek/deepseek-chat:nitro"), { permaslug: "deepseek/deepseek-chat", variant: "standard" })
})

test("aggregates per-endpoint effective pricing into provider slugs weighted by traffic", () => {
  const pricing = aggregateEffectivePricing([
    { providerSlug: "relace", effectiveInputPrice: 0.007, effectiveOutputPrice: 0.4, cacheHitRate: 0.95, totalTokens: 75 },
    { providerSlug: "relace", effectiveInputPrice: 0.015, effectiveOutputPrice: 0.2, cacheHitRate: 0.9, totalTokens: 25 },
    { providerSlug: "empty" },
  ], 10)
  const relace = pricing.get("relace")!
  assert.ok(Math.abs((relace.cacheHitRate ?? 0) - 0.9375) < 1e-9)
  // Weighted input 0.009, output 0.35; blended at 10:1 -> (10 * 0.009 + 0.35) / 11
  assert.ok(Math.abs((relace.effectivePrice ?? 0) - (10 * 0.009 + 0.35) / 11) < 1e-9)
  assert.equal(pricing.has("empty"), false)
  assert.equal(formatEffectivePrice(1.5), "$1.50")
  assert.equal(formatEffectivePrice(undefined), "—")
})

test("computes the model input/output ratio from activity rows with a default fallback", () => {
  assert.equal(inputOutputRatio([{ total_prompt_tokens: 300, total_completion_tokens: 30 }]), 10)
  assert.equal(inputOutputRatio([]), undefined)
  assert.equal(inputOutputRatio([{ total_prompt_tokens: 0, total_completion_tokens: 5 }]), undefined)
  assert.equal(DEFAULT_INPUT_OUTPUT_RATIO, 10)
})

test("fetches effective pricing and typical mix once per model, and refetches on refresh", async () => {
  clearEffectivePricingCache()
  const host = "https://openrouter.ai/api/frontend/v1/public/stats"
  const calls: string[] = []
  const fetchImpl = async (input: any) => {
    const url = String(input)
    calls.push(url)
    if (url.startsWith(`${host}/effective-pricing`)) {
      assert.ok(url.includes(`permaslug=${encodeURIComponent("openai/gpt-4.1")}&variant=standard`))
      return Response.json({ data: { providerSummaries: [
        { providerSlug: "openai", effectiveInputPrice: 1.176, effectiveOutputPrice: 8, cacheHitRate: 0.55, totalTokens: 100 },
        { providerSlug: "azure", effectiveInputPrice: 1.017, effectiveOutputPrice: 8.79, cacheHitRate: 0.72, totalTokens: 50 },
      ] } })
    }
    if (url.startsWith(`${host}/model-activity`)) {
      return Response.json({ data: { analytics: [{ total_prompt_tokens: 1000, total_completion_tokens: 100 }] } })
    }
    throw new Error(`unexpected ${url}`)
  }
  try {
    const first = await fetchEffectivePricing("openai/gpt-4.1", { fetchImpl: fetchImpl as typeof fetch, now: 1000 })
    assert.equal(calls.length, 2)
    assert.ok(Math.abs((first.get("openai")?.effectivePrice ?? 0) - (10 * 1.176 + 8) / 11) < 1e-9)
    const cached = await fetchEffectivePricing("openai/gpt-4.1", { fetchImpl: fetchImpl as typeof fetch, now: 2000 })
    assert.equal(calls.length, 2)
    assert.equal(cached.get("azure")?.cacheHitRate, 0.72)
    await fetchEffectivePricing("openai/gpt-4.1", { fetchImpl: fetchImpl as typeof fetch, now: 3000, refresh: true })
    assert.equal(calls.length, 4)
    await fetchEffectivePricing("openai/gpt-4.1", { fetchImpl: fetchImpl as typeof fetch, now: 3000 + 11 * 60 * 1000 })
    assert.equal(calls.length, 6)
  } finally {
    clearEffectivePricingCache()
  }
})

test("merges effective pricing into providers and tolerates stats failures", async () => {
  clearEffectivePricingCache()
  const endpointsResponse = { data: { endpoints: [
    endpoint({ tag: "openai", provider_name: "OpenAI", pricing: { prompt: "0.000002", completion: "0.000008" } }),
    endpoint({ tag: "azure", provider_name: "Azure", pricing: { prompt: "0.000002", completion: "0.000008" } }),
  ] } }
  const withStats = async (input: any) => {
    const url = String(input)
    if (url.includes("/api/v1/models/")) return Response.json(endpointsResponse)
    if (url.includes("/effective-pricing")) {
      return Response.json({ data: { providerSummaries: [
        { providerSlug: "openai", effectiveInputPrice: 2, effectiveOutputPrice: 8, cacheHitRate: 0.5, totalTokens: 10 },
      ] } })
    }
    return Response.json({ data: { analytics: [] } })
  }
  try {
    const providers = await fetchProviders("openai/gpt-4.1", { fetchImpl: withStats as typeof fetch })
    const openai = providers.find((item) => item.slug === "openai")!
    assert.ok(Math.abs((openai.effectivePrice ?? 0) - (10 * 2 + 8) / 11) < 1e-9)
    assert.equal(openai.cacheHitRate, 0.5)
    assert.equal("effectivePrice" in providers.find((item) => item.slug === "azure")!, false)

    clearEffectivePricingCache()
    const failingStats = async (input: any) => {
      const url = String(input)
      if (url.includes("/api/v1/models/")) return Response.json(endpointsResponse)
      return new Response("no", { status: 503 })
    }
    const plain = await fetchProviders("openai/gpt-4.1", { fetchImpl: failingStats as typeof fetch })
    assert.equal(plain.length, 2)
    assert.equal("effectivePrice" in plain[0], false)
  } finally {
    clearEffectivePricingCache()
  }
})
