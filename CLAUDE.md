# mapy-geocode-mcp: notes for agents

Public repository. A local (stdio) MCP server with one tool, `locate_place`, backed by the Mapy.com geocoding API.

## Rules

- **Zero runtime dependencies.** The MCP protocol is hand-written in `src/protocol.mjs` so that `npx` installs
  nothing but this package. Do not add an SDK or any other dependency without asking.
- **Local only.** No HTTP listener, no remote mode. This is a stated design decision (see README).
- **Nothing is stored.** No cache, no query log: the Mapy.com API terms forbid storing results.
- **Public repo:** no names of people or companies using it, no real API keys, no private coordinates. Examples use
  the centre of Prague (`50.0875,14.4213`).
- Tests must not touch the network; inject `fetch` / `geocode` instead.
- Every bug fix ships with a regression test that fails on the old code.

## Layout

- `bin/mapy-geocode-mcp.mjs`: executable entry point.
- `src/stdio.mjs`: line-based stdio loop. `src/protocol.mjs`: JSON-RPC / MCP methods.
- `src/tool.mjs`: the tool (validation, distance, radius verdict). `src/mapy.mjs`: API client.
- `src/config.mjs`: environment parsing. `src/geo.mjs`: distance and direction maths.

## Commands

- Test: `node --test`
- Release: bump `version` in `package.json`, update the tag in the README install snippets, commit, then
  `git tag vX.Y.Z && git push --tags`. Users install a pinned tag tarball via `npx`.
