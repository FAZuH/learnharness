# External MCP servers

LearnHarness connects to external MCP servers and exposes their tools to the teacher and practice agents. The prober never receives MCP tools.

## Configuration

Settings live in `<LH_DATA_DIR>/mcp.json`, separate from `settings.json` because they can hold secrets. The file is written with mode 0600. `<LH_DATA_DIR>` is the app data directory: Electron sets it to `<Electron userData>/data` (on macOS `~/Library/Application Support/LearnHarness/data/`), development defaults to the repository `data/`, and the `LH_DATA_DIR` environment variable overrides both. The MCPs tab shows the resolved path for this install.

```json
{
  "version": 1,
  "mcpServers": {
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" },
      "description": "Documentation search",
      "enabled": true,
      "timeout": 30
    },
    "local": {
      "command": "node",
      "args": ["/path/to/server.mjs"],
      "env": { "API_TOKEN": "<token>" },
      "enabled": true
    }
  }
}
```

Each entry is either stdio (`command`, optional `args`, `env`, `cwd`) or Streamable HTTP (`url`, optional `headers`). `enabled` defaults to true. `timeout` is the per-call timeout in seconds and defaults to 30.

`GET /api/mcp` never returns secret values. Every `env` and `header` value comes back as `MCP_MASKED`. Sending that value back in a `PUT` keeps the stored secret; any other value replaces it. A masked value with no stored secret is rejected. `PUT /api/mcp` validates every entry before writing, so an invalid server cannot start. `POST /api/mcp/reload` reconnects after a manual edit. A malformed file is reported as an error in the MCPs tab instead of failing the settings page.

## Tool naming

A server's tools become normal `AgentTool`s. Names are `mcp__<server>__<tool>`, sanitized to characters providers accept and shortened with a hash suffix when needed. Names that collide with builtin or plugin tools get a different suffix. The model-facing description starts with `[MCP <server>]`, and oversized text output is truncated in the middle.

## Trust warning

MCP servers run with your user permissions. A stdio server is a local command with broad file and network access; it is not sandboxed. Add only servers you trust. A broken server is marked degraded and retried with capped backoff, and it never blocks a chat turn.

## Packaged desktop

The AppImage does not put `node` or `npx` on `PATH`. For a stdio server whose command is `node` (or an absolute path ending in `/node`), LearnHarness starts Electron's own binary with `ELECTRON_RUN_AS_NODE=1`. Other commands are left untouched.

## Add a server from the UI

Open Settings → Extensions → MCPs, then choose Add MCP server. Enter a name, pick stdio or http, fill the command and arguments or the URL, add any environment variables or headers, and save. The server appears in the list with its type, status and cached tool count. Use the toggle to enable or disable it, or edit and remove it from the same list. To manage the raw file, edit `mcp.json` directly and choose Reload from mcp.json.
