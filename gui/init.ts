import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { formatCacheHitRate, formatEffectivePrice, formatPrice, metricsLine } from "./shared/format.ts"
import { isOpenRouterModel, normalizeModelID, shortModelID } from "./shared/model.ts"
import { priceExtreme, priceExtremes, providerSortOptions, sortProviders } from "./shared/providers.ts"
import type { PriceExtreme, PriceKey, ProviderSort } from "./shared/providers.ts"
import type { ProviderInfo } from "./shared/types.ts"

const RPC_ID = "opencode-openrouter-provider"

interface ProvidersResult {
  modelID: string | null
  providers: ProviderInfo[]
  selected: string | null
}

type ComposerState =
  | { kind: "openrouter"; id: string }
  | { kind: "other" }
  | { kind: "unknown" }

function message(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message)
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export default plugin.defineWindow<{ refreshIntervalMs?: number }>((ctx) => {
  const configured = Number(ctx.options?.refreshIntervalMs)
  const refreshIntervalMs = Number.isFinite(configured) ? Math.max(15_000, configured) : 60_000

  const Composer = ctx.GetService("Composer")
  const Dialog = ctx.GetService("Dialog")
  const Layout = ctx.GetService("Layout")
  const Models = ctx.GetService("Models")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Timeline = ctx.GetService("Timeline")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()

  // The list is shared by the panel tab and the modal dialog (opened by the
  // composer pill and the /openrouter new-session fallback); only the container differs.
  let providers: ProviderInfo[] = []
  let selected: string | null = null
  let sort: ProviderSort = "name"
  let reverse = false
  let loading = false
  let saving = false
  let error = ""
  let dataModelID = ""
  let fallbackModel: string | null = null
  let generation = 0
  let lastFetchAt = 0

  function composerState(): ComposerState {
    const model = Composer.Model()
    if (!model) return { kind: "unknown" }
    return isOpenRouterModel(model.providerId, model.modelId)
      ? { kind: "openrouter", id: normalizeModelID(model.modelId) }
      : { kind: "other" }
  }

  function composerKey(): string {
    const state = composerState()
    return state.kind === "openrouter" ? `or:${state.id}` : state.kind
  }

  function currentModelID(): string {
    const state = composerState()
    if (state.kind === "openrouter") return state.id
    return state.kind === "unknown" ? (fallbackModel ?? "") : ""
  }

  function selectedName(): string | null {
    return providers.find((provider) => provider.slug === selected)?.name ?? null
  }

  function publishBadge(): void {
    const name = selectedName()
    if (dataModelID && name) {
      Models.SetBadges([{ providerId: "openrouter", modelId: dataModelID, label: name }])
    } else {
      Models.SetBadges([])
    }
  }

  async function openRouterKey(): Promise<string | undefined> {
    try {
      const res = await Server.RequestAsync("GET", "/api/credential")
      const body = res.json as { data?: unknown } | unknown[] | undefined
      const list = Array.isArray(body) ? body : body?.data
      if (!Array.isArray(list)) return undefined
      const credential = list.find(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as { active?: unknown }).active === true &&
          String((item as { integrationID?: unknown }).integrationID).toLowerCase() === "openrouter" &&
          (item as { value?: { type?: unknown; key?: unknown } }).value?.type === "key" &&
          typeof (item as { value?: { key?: unknown } }).value?.key === "string",
      ) as { value: { key: string } } | undefined
      return credential?.value.key
    } catch {
      return undefined
    }
  }

  async function rpc<T>(method: string, input: Record<string, unknown>): Promise<T> {
    const res = await Server.RpcAsync<T>(RPC_ID, method, input)
    if (!res.ok) throw new Error(res.error ?? `${method} failed (${res.status})`)
    // The HTTP RPC envelope wraps the handler result in `output`.
    const body = res.json as { output?: T } | T | undefined
    return (body && typeof body === "object" && "output" in body ? body.output : body) as T
  }

  async function load(force = false): Promise<void> {
    const state = composerState()
    const attempt = ++generation

    if (state.kind === "other") {
      providers = []
      selected = null
      dataModelID = ""
      fallbackModel = null
      error = ""
      loading = false
      publishBadge()
      changed.Fire()
      return
    }

    const requestID = state.kind === "openrouter" ? state.id : null
    if (requestID !== dataModelID && requestID !== null) {
      providers = []
      selected = null
      error = ""
    }
    if (!Server.IsLive()) {
      if (attempt === generation) {
        error = "Server offline"
        loading = false
        changed.Fire()
      }
      return
    }

    loading = true
    changed.Fire()
    try {
      const apiKey = await openRouterKey()
      if (attempt !== generation) return
      const result = await rpc<ProvidersResult>("providers", {
        ...(requestID ? { modelID: requestID } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(force ? { refreshPricing: true } : {}),
      })
      if (attempt !== generation) return
      if (state.kind === "unknown") fallbackModel = result.modelID
      dataModelID = result.modelID ?? requestID ?? ""
      providers = result.providers ?? []
      selected = result.selected
      error = ""
      lastFetchAt = Date.now()
      publishBadge()
    } catch (reason) {
      if (attempt === generation) error = message(reason)
    } finally {
      if (attempt === generation) {
        loading = false
        changed.Fire()
      }
    }
  }

  async function choose(provider: ProviderInfo | undefined, surface: "panel" | "dialog"): Promise<void> {
    const id = currentModelID()
    if (!id || saving) return
    saving = true
    changed.Fire()
    try {
      if (provider) {
        await rpc("select", { modelID: id, provider: provider.slug, providerName: provider.name })
        selected = provider.slug
        publishBadge()
        Toast.Success(
          `${provider.name} selected`,
          `${shortModelID(id)} will use only this provider. Fallbacks are disabled.`,
        )
      } else {
        await rpc("clear", { modelID: id })
        selected = null
        publishBadge()
        Toast.Info(
          "Automatic routing restored",
          `${shortModelID(id)} will use OpenRouter's normal routing and fallbacks.`,
        )
      }
      changed.Fire()
      if (surface === "dialog") Dialog.Close()
    } catch (reason) {
      Toast.Error("Could not save provider selection", message(reason))
    } finally {
      saving = false
      changed.Fire()
    }
  }

  function extremeStyle(extreme: PriceExtreme) {
    return extreme === "cheapest"
      ? { color: "status-success" as const, weight: "semibold" as const }
      : extreme === "most-expensive"
        ? { color: "status-danger" as const, weight: "semibold" as const }
        : {}
  }

  function priceCell(label: string, provider: ProviderInfo, key: PriceKey, extremes: ReturnType<typeof priceExtremes>): UiNode {
    const extreme = priceExtreme(provider, key, extremes)
    return ui.col({ gap: 1 }, [
      ui.text(label, { size: 10, color: "text-weak" }),
      ui.text(formatPrice(provider[key]), {
        size: 12,
        tabular: true,
        ...extremeStyle(extreme),
      }),
    ])
  }

  function providerRow(view: View, provider: ProviderInfo, extremes: ReturnType<typeof priceExtremes>, surface: "panel" | "dialog"): UiNode {
    const active = selected === provider.slug
    const metrics = metricsLine(provider)
    return ui.frame(
      {
        key: provider.slug,
        w: "full",
        pad: 10,
        fill: active ? "bg-strong" : undefined,
        border: active ? "border-weak" : "border-weak",
        borderWidth: 1,
        cursor: "pointer",
        role: "button",
        label: `${provider.name} provider`,
        onPress: view.Handler(() => {
          void choose(provider, surface)
        }),
      },
      [
        ui.col({ gap: 6, w: "full" }, [
          ui.row({ gap: 8, align: "center", w: "full" }, [
            ui.text(active ? "●" : "○", { size: 12, color: active ? "status-success" : "text-weak" }),
            ui.text(provider.name, { size: 13, weight: "semibold", wrap: true, grow: 1 }),
            ...(provider.variantCount > 1 ? [ui.badge({ text: `+${provider.variantCount - 1}` })] : []),
          ]),
          ui.row({ gap: 16, w: "full" }, [
            ui.col({ gap: 1 }, [
              ui.text("Effective /M", { size: 10, color: "text-weak" }),
              ui.text(formatEffectivePrice(provider.effectivePrice), {
                size: 12,
                tabular: true,
                ...extremeStyle(priceExtreme(provider, "effectivePrice", extremes)),
              }),
            ]),
            priceCell("Input /M", provider, "promptPrice", extremes),
            priceCell("Output /M", provider, "completionPrice", extremes),
            priceCell("Cache read /M", provider, "cacheReadPrice", extremes),
            ui.col({ gap: 1 }, [
              ui.text("Cache hit rate", { size: 10, color: "text-weak" }),
              ui.text(formatCacheHitRate(provider.cacheHitRate), {
                size: 12,
                tabular: true,
                ...extremeStyle(priceExtreme(provider, "cacheHitRate", extremes, true)),
              }),
            ]),
          ]),
          ...(metrics !== "Metrics unavailable" ? [ui.text(metrics, { size: 11, color: "text-weak", wrap: true })] : []),
        ]),
      ],
    )
  }

  function listBody(view: View, surface: "panel" | "dialog"): UiNode {
    const modelID = currentModelID()
    if (!modelID) {
      return ui.text(composerState().kind === "other"
        ? "This model's provider is not OpenRouter."
        : "Select an OpenRouter model in the composer to compare and pin its upstream providers.", {
        size: 12,
        color: "text-weak",
        wrap: true,
      })
    }
    const sorted = sortProviders(providers, sort, reverse)
    const extremes = priceExtremes(providers)
    const automatic = ui.frame(
      {
        key: "automatic",
        w: "full",
        pad: 10,
        fill: selected === null ? "bg-strong" : undefined,
        border: "border-weak",
        borderWidth: 1,
        cursor: "pointer",
        role: "button",
        label: "Automatic routing",
        onPress: view.Handler(() => {
          void choose(undefined, surface)
        }),
      },
      [
        ui.col({ gap: 4, w: "full" }, [
          ui.row({ gap: 8, align: "center" }, [
            ui.text(selected === null ? "●" : "○", { size: 12, color: selected === null ? "status-success" : "text-weak" }),
            ui.text("Automatic routing", { size: 13, weight: "semibold" }),
          ]),
          ui.text("OpenRouter chooses the provider and permits fallbacks.", { size: 11, color: "text-weak", wrap: true }),
        ]),
      ],
    )
    const list = ui.virtualList({
      key: `providers:${sort}:${reverse}`,
      w: "full",
      grow: 1,
      count: sorted.length,
      estimatedRowHeight: 92,
      version: `${dataModelID}:${sort}:${reverse}:${selected ?? ""}:${providers.map((p) => p.slug).join(",")}:${changed.Version()}`,
      gap: 8,
      renderRow: (index: number) => providerRow(view, sorted[index], extremes, surface),
      rowKey: (index: number) => sorted[index]?.slug ?? String(index),
    })
    return ui.col({ gap: 10, w: "full", grow: 1, h: "full" }, [
      automatic,
      ...(loading && providers.length === 0 ? [ui.row({ gap: 8, align: "center" }, [ui.loader({}), ui.text("Loading live provider data…", { size: 12, color: "text-weak" })])] : []),
      ...(error ? [ui.text(error, { size: 12, color: "status-danger", wrap: true, role: "alert" })] : []),
      ...(!loading && !error && providers.length === 0 ? [ui.text("No providers were reported for this model.", { size: 12, color: "text-weak" })] : []),
      list,
      ui.text("Prices are USD per million tokens. Throughput, latency, and uptime are rolling 30-minute metrics when available.", {
        size: 10,
        color: "text-weaker",
        wrap: true,
      }),
    ])
  }

  function header(view: View, surface: "panel" | "dialog"): UiNode {
    const modelID = currentModelID()
    return ui.row({ gap: 8, align: "center", w: "full" }, [
      ui.col({ gap: 2, grow: 1 }, [
        ui.text("Provider routing", { size: 14, weight: "semibold" }),
        ui.text(modelID ? shortModelID(modelID, 70) : "No OpenRouter model selected", { size: 11, color: "text-weak", wrap: true }),
      ]),
      ...(surface === "dialog"
        ? [
            ui.button({
              text: "Open side panel",
              icon: "openrouter",
              size: "small",
              variant: "outline",
              disabled: !hasSessionMessages(),
              help: hasSessionMessages() ? undefined : "Available once the session has its first message",
              onPress: view.Handler(() => {
                Layout.OpenPanel("providers")
                Dialog.Close()
              }),
            }),
          ]
        : []),
      ui.iconButton({
        icon: "refresh",
        label: "Refresh OpenRouter providers",
        size: "small",
        disabled: !modelID || loading || saving,
        onPress: view.Handler(() => {
          void load(true)
        }),
      }),

      ...(surface === "dialog"
        ? [
            ui.iconButton({
              icon: "close",
              label: "Close",
              size: "small",
              onPress: view.Handler(() => {
                Dialog.Close()
              }),
            }),
          ]
        : []),
    ])
  }

  function sortRow(view: View): UiNode {
    return ui.row({ gap: 8, align: "center", w: "full" }, [
      ui.text("Sort", { size: 12, color: "text-weak" }),
      ui.select({
        key: "sort",
        value: sort,
        label: "Sort providers",
        options: providerSortOptions.map((option) => ({ value: option.value, label: option.label })),
        onChange: view.Handler((event) => {
          sort = (event.value ?? "name") as ProviderSort
          changed.Fire()
        }),
      }),
      ui.checkbox({
        key: "reverse",
        text: "Reverse",
        checked: reverse,
        onChange: view.Handler((event) => {
          reverse = Boolean(event.checked)
          changed.Fire()
        }),
      }),
    ])
  }

  function surfaceNode(view: View, surface: "panel" | "dialog"): UiNode {
    const body = ui.col({ gap: 10, w: "full", h: "full", grow: 1 }, [
      header(view, surface),
      ...(currentModelID() ? [sortRow(view)] : []),
      listBody(view, surface),
    ])
    if (surface === "dialog") {
      return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base" }, [
        ui.col({ pad: 16, gap: 10, w: "full", h: "full", grow: 1 }, [body]),
      ])
    }
    return ui.col({ pad: 12, gap: 10, w: "full", h: "full", grow: 1, fill: "bg-base" }, [body])
  }

  function versionKey(extra: string): string {
    const model = Composer.Model()
    return `${extra}:${model?.providerId ?? ""}/${model?.modelId ?? ""}:${Server.IsLive()}:${changed.Version()}`
  }

  // The host may clear plugin badges when its model catalog reloads.
  Models.Changed.Connect(() => publishBadge())

  // Redraw when turns arrive so the dialog's side-panel button enables.
  Timeline.Changed.Connect(() => changed.Fire())

  // Watch the composer model (the host offers no model-changed signal) and
  // refresh on the configured interval; fetch only while a model needs it.
  task.spawn(async () => {
    let watchedKey = ""
    while (!task.signal.aborted) {
      const key = composerKey()
      if (key !== watchedKey) {
        watchedKey = key
        await load()
      } else if (composerState().kind !== "other" && Date.now() - lastFetchAt >= refreshIntervalMs) {
        await load()
      }
      if (task.signal.aborted) break
      await task.wait(1)
    }
  })

  // A side-panel tab needs a session with messages; on a draft (or a session
  // with no turns yet) OpenPanel is a no-op, so fall back to the dialog.
  function hasSessionMessages(): boolean {
    const session = Sessions.Routed()
    return !!session && Timeline.Turns(session.id).length > 0
  }

  function openTabOrDialog(): void {
    void load()
    if (hasSessionMessages()) {
      Layout.OpenPanel("providers")
    } else {
      Dialog.Open("providers-dialog")
    }
  }

  ctx.AddCommand({
    id: "open",
    title: "OpenRouter: Select upstream provider",
    description: "Compare live providers and pin one without fallbacks",
    group: "Provider",
    slash: { name: "openrouter" },
    run: openTabOrDialog,
  })

  ctx.AddCommand({
    id: "open-alias",
    title: "OpenRouter: Select upstream provider",
    hidden: true,
    slash: { name: "or-provider" },
    run: openTabOrDialog,
  })

  ctx.AddPanel({
    id: "providers",
    title: "OpenRouter",
    description: "Pin an OpenRouter upstream provider for this model",
    icon: "openrouter",
    wide: true,
    mobile: { title: "OpenRouter", order: 50, kind: "drawer", icon: "openrouter" },
    render: (view, props) =>
      view.Memo("providers-panel", versionKey(`panel:${props.sessionId}:${props.width}`), () =>
        surfaceNode(view, "panel"),
      ),
  })

  ctx.AddDialog({
    id: "providers-dialog",
    title: "OpenRouter providers",
    size: "large",
    render: (view) =>
      view.Memo("providers-dialog", versionKey("dialog"), () => surfaceNode(view, "dialog")),
  })

  ctx.AddComposerPill({
    id: "provider",
    order: 10,
    show: () => {
      const state = composerState()
      if (state.kind !== "openrouter") return null
      const name = dataModelID === state.id ? selectedName() : null
      return {
        label: name ? `Provider: ${name}` : "Provider: Automatic",
        title: "OpenRouter provider routing",
        icon: "openrouter",
      }
    },
    run: () => {
      void load()
      Dialog.Open("providers-dialog")
    },
  })
})
