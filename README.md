# OpenCode OpenRouter Provider

An OpenCode terminal and Desktop plugin that lists the upstream providers for the active OpenRouter model and pins the provider you select.
<img width="1376" height="655" alt="image" src="https://github.com/user-attachments/assets/fd5c1544-b13b-4489-b6ce-c09ee81e82cd" />


## Features

- Native terminal sidebar and Desktop surfaces (side panel, composer pill dialog, and modal dialog) show input, output, cache-read, and effective prices per million tokens, plus each provider's cache hit rate.
- Effective price combines each provider's real cache hit rate with the model's typical input/output token mix from OpenRouter's public stats. It is cached in memory for 10 minutes per model, and the Refresh button in the panel or dialog clears the cache and refetches.
- Rolling 30-minute throughput, latency, and uptime when OpenRouter supplies them; one-day uptime is used as a labelled fallback.
- Click a provider to force subsequent requests for that model to use it.
- Hard routing uses `provider.order` and `provider.only` with `allow_fallbacks: false`; OpenRouter cannot silently fail over to another provider.
- “Automatic routing” restores normal routing for the model.
- `/openrouter` (or `/or-provider`) opens a searchable terminal provider picker. In Desktop, `/openrouter` opens the side-panel tab, except in a new or empty session, where it opens the modal picker instead. A pill above the composer, shown only for OpenRouter models and labelled with the pinned provider, also opens the modal picker. The modal picker has an **Open side panel** button.
- Terminal and Desktop selections share the same per-model state and refresh every 60 seconds by default.

## Install

Requires OpenCode 2.6.0 or newer. Desktop support uses OpenCode's Rust GUI plugin API (contract 1.22); older Electron-era Desktop builds ignore the GUI part.

### Ask your AI assistant

Paste this into OpenCode or any AI coding assistant:

```text
Install the OpenCode plugin "opencode-openrouter-provider" from
https://github.com/Jackster/OpenRouter-Provider-Plugin, add it to my
OpenCode configuration, and tell me how to restart so it takes effect.
```

### From the command line

```sh
opencode plugin add github:Jackster/OpenRouter-Provider-Plugin
```

### Manual configuration

Add the Git package specifier to the `plugins` array in your global `opencode.json`:

```json
{
  "plugins": [
    "github:Jackster/OpenRouter-Provider-Plugin"
  ]
}
```

### From a local checkout

```sh
opencode plugin add /absolute/path/to/OpenRouter-Provider-Plugin
```

For a manual local installation, add a `file://` URL to the `plugins` array in your global `opencode.json`:

```json
{
  "plugins": [
    "file:///absolute/path/to/OpenRouter-Provider-Plugin"
  ]
}
```

The package exports `./server`, `./tui` (TypeScript source at `src/tui.tsx`), and `./gui-experimental` (at `gui/plugin.toml`). OpenCode finds these from the same plugin entry and loads the TypeScript parts directly, with no build step. Restart the terminal after installation or an upgrade. In Desktop, open **Settings > Extensions > Plugins**, ensure the plugin is enabled, and click **Reload** after upgrading.

## Use

1. Connect OpenRouter in OpenCode and select an OpenRouter model.
2. In the terminal, expand **OpenRouter Provider** in the session sidebar. In Desktop, use the **OpenRouter** tab in the session side panel, or the provider pill above the composer that appears when an OpenRouter model is selected. In a new session, `/openrouter` opens the modal picker instead of the side-panel tab.
3. Click a provider. The filled dot marks the active selection.
4. Click **Automatic routing** to remove the pin.

The plugin reads the model currently selected in the prompt, including in new sessions. Before a new session's first message (when the host cannot name a model yet), it falls back to your most recently used OpenRouter model, which is what the new session will send with. Provider selection affects subsequent requests, including retries and continuation turns for that model.

Input, output, cache-read, and effective prices are shown separately in **USD per million tokens**. Input, output, and cache-read are list prices for those token types; **effective price is USD per million typical mixed tokens**, with input and output combined in the model's usual traffic mix. With `R` prompt tokens per completion token, `effective = (R * effectiveInputPrice + effectiveOutputPrice) / (R + 1)`; effectiveInputPrice is already cache-adjusted as `(1 - hitRate) * inputPrice + hitRate * cacheReadPrice`, so `$0.44/M` means about $0.44 for a million tokens in the typical input:output proportion, including cache hits. `R` comes from OpenRouter's model activity (10:1 when activity data is unavailable). See OpenRouter's [How OpenRouter Routes Traffic Between Providers](https://openrouter.ai/docs/guides/providers/traffic-routing) for its effective-price definition, the internal routing metric this estimate follows. Cache hit rate is the provider's recent cache hit share for this model. Throughput is tokens per second; latency is time to first token. Missing prices display as `—`, never as zero; unavailable metrics are omitted to reduce clutter. Region and service-tier endpoints are grouped under their routable provider slug; a `+N` suffix indicates additional variants.

Use the **Sort** control in the terminal sidebar, `/openrouter` picker, or Desktop panel to order providers by name, input/output/cache-read/effective price, cache hit rate, latency, or throughput, and the **Reverse** toggle to flip the direction (default: cheapest price, highest cache hit rate, lowest latency, highest throughput first). In the provider list, the cheapest available price in each price column (including effective price) and the highest cache hit rate are **green**; the most expensive price and the lowest cache hit rate are **red**. Tied extremes are not highlighted; missing values remain unhighlighted and sort last.

## Credentials and privacy

OpenRouter's public endpoints API provides pricing, uptime, throughput, and latency. OpenRouter currently requires an API key for throughput and latency. Effective pricing and typical token-mix data come from OpenRouter's public (unauthenticated) model stats endpoints, and the plugin sends no credential to them. The plugin uses the active OpenRouter credential loaded by OpenCode (or `OPENROUTER_API_KEY` in the terminal) only as the Authorization header for the endpoints request. Desktop passes the key transiently to its server RPC for the same lookup. It never writes the key to its state file or displays it.

Only model IDs, provider selections, and recent session model mappings are stored in `openrouter-provider.json` under OpenCode's configuration directory.

## Configuration

Set plugin options on its entry in `opencode.json` (minimum refresh interval: 15 seconds):

```json
{
  "plugins": [
    ["opencode-openrouter-provider", { "refreshIntervalMs": 60000 }]
  ]
}
```

## Development

Requires Node.js 24+ for the built-in TypeScript test runner.

```sh
npm install
npm run check
```

The check runs typechecking (including the Desktop `gui/` folder against the 1.22 contract types), unit and RPC tests. Shared pure modules live in `gui/shared/` (the Desktop plugin folder cannot import from outside itself), with re-export shims in `src/`. Tests cover model normalization, endpoint grouping, authenticated fetches, formatting, persistence, Desktop RPC handlers, and hard-routing behavior.

To exercise the real Desktop GUI without disturbing your daily setup, use a throwaway config/data dir with a private server (`opencode serve --port <free>`) and launch Desktop against it with `OPENCODE_NO_LOCAL_SERVER=1 OPENCODE_SERVER_URL=http://127.0.0.1:<port> OPENCODE_SERVER_PASSWORD=<printed password> opencode-desktop --no-local-server --plugin-dir gui --plugin-hot`. Add `OPENCODE_OPENROUTER_STATE_PATH` pointing at a seeded copy if you don't want test selections in your real state file. The real state file does not follow `XDG_CONFIG_HOME`. Headless fixture rendering also works: `opencode-desktop --scene session --plugin-dir gui --snap out.png --tree out.json --settle --whole-window`. See `agents/issues/1-desktop-rust-gui-migration/research.md` for the full recipe and nested-Gamescope screenshot workflow.

The sidebar rendering and mouse-interaction check requires Node.js 26.4 or newer with native FFI enabled:

```sh
node --experimental-ffi tests/verify-sidebar.mjs
```

It renders the real terminal component at 38 and 72 columns with deterministic endpoint data, then verifies provider selection and automatic-routing reset.
