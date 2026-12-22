# botmux-plugin-template

Official Bun 1.5 native TypeScript project template consumed by `botmux plugin init`.

Source: https://github.com/botmux-ai/botmux-plugin-template

Botmux downloads the published `@botmux-ai/plugin-template` package from npm
into a temporary directory, renders the generated project, and then removes
the temporary package. The template package is not installed into the
generated plugin repository.

```bash
botmux plugin init agent-chrome
cd botmux-plugin-agent-chrome
bun install
bun run test
```

The generated plugin uses Bun throughout its development loop:

- native TypeScript sources executed directly by Bun 1.5.0;
- `bun check` for strict typechecking;
- `Bun.build()` for self-contained `target: 'bun'` runtime entries and a
  `target: 'browser'` Dashboard entry;
- `bun:test` for unit tests;
- an atomic `dist/` swap with `dist/botmux-build/stamp` written last;
- no esbuild, tsx, or Node build dependency.

The repository itself is not a Botmux plugin. It has the same split as a
Create React App custom template:

```plain
template.json       package.json fields for the generated project
template/           project files copied into the generated repository
```

Files below `template/` are copied byte-for-byte by default. Only files with a
`.tmpl` suffix are rendered, and the suffix is removed in the generated
project. Template paths may also contain variables, for example:

```plain
template/skills/{{pluginId}}/SKILL.md.tmpl
```

Supported variables are `pluginId`, `packageName`, `repoName`, `displayName`,
`commandPrefix`, and `envPrefix`.

The generator is implemented in Botmux Core. This repository never supplies
executable generator code, so choosing a template does not grant it an extra
code-execution phase. Current Core uses Bun to fetch template packages when a
usable Bun exists and falls back to npm otherwise. After rendering, a template
whose `packageManager` starts with `bun@` runs `bun install` and `bun run test`;
legacy Node templates keep `npm install` / `npm test`. A Bun template on a host
with no usable Bun fails explicitly with `plugin_self_test_bun_unavailable`.

The generated MCP descriptor is `["bun", "./mcp/server.js"]`. Bun-hosted Core
reuses its current runtime (including standalone support); when Core runs under
Node, the Gateway host must have `bun` installed and visible on `PATH`.

## Validate

```bash
bun install --frozen-lockfile
bun run typecheck
bun run validate
bun run test
```

`scripts/validate-template.ts` runs under `bun:test`. It renders a real plugin,
checks paths, variables, collisions, reserved files and the symlink policy,
then executes `bun install` and the generated project's complete `bun run test`
chain. That chain builds and validates an isolated `dist/` copy, probes MCP
stdio with only Bun on `PATH`, and starts the service for a real health check.
Additional behavior tests cover clean-state `npm publish --dry-run`, both stdio
and streamable HTTP validation, non-execution of browser Dashboard code,
function-handler descriptions, hyphen/underscore Skill-name uniqueness, and
dist/stamp symlink and hardlink attacks.

## Release

Pushing a `v*` tag runs two independent jobs: a GitHub Release containing the
npm tarball and its SRI SHA-512 file, and npm publication through OIDC Trusted
Publishing. Both jobs rerun the Bun validation chain before publishing.
