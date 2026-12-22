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
code-execution phase. Core prefers `bun install` and `bun run test` for this
template, while retaining the npm fallback for older templates and hosts.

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

## Release

Pushing a `v*` tag runs two independent jobs: a GitHub Release containing the
npm tarball and its SRI SHA-512 file, and npm publication through OIDC Trusted
Publishing. Both jobs rerun the Bun validation chain before publishing.
