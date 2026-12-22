import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const runtimeRoot = join(repoRoot, 'dist');

function fail(message: string): never {
  throw new Error(message);
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function assertNoSymlinks(path: string): void {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) fail(`plugin dist must not contain symlinks: ${path}`);
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) assertNoSymlinks(join(path, name));
}

async function unusedPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve());
  });
  const address = probe.address();
  if (!address || typeof address === 'string') fail('could not allocate service probe port');
  const { port } = address;
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function probeService(cleanRoot: string): Promise<void> {
  const port = await unusedPort();
  const child = spawn(process.execPath, ['./service/server.js'], {
    cwd: cleanRoot,
    env: { PATH: dirname(process.execPath), HOME: cleanRoot, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (child.exitCode !== null) fail(`template service exited before health check: ${stderr}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(250) });
        if (response.ok) {
          const body = await response.json() as { ok?: boolean };
          if (body.ok === true) { healthy = true; break; }
        }
      } catch { /* service is still starting */ }
      await Bun.sleep(50);
    }
    if (!healthy) fail(`template service health probe failed: ${stderr}`);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>(resolve => child.once('exit', () => resolve())),
        Bun.sleep(2_000).then(() => { if (child.exitCode === null) child.kill('SIGKILL'); }),
      ]);
    }
  }
}

if (!globalThis.Bun) fail('scripts/validate.ts must run with Bun 1.5');
const pkg = readJson(join(repoRoot, 'package.json'));
if (pkg.packageManager !== 'bun@1.5.0') fail('package.json#packageManager must pin bun@1.5.0');
if (!pkg.keywords?.includes('botmux-plugin')) fail('package.json must include keywords: ["botmux-plugin"]');
if (!/^[a-z][a-z0-9._-]{0,63}$/.test(pkg.botmux?.id ?? '')) fail('package.json#botmux.id is invalid');
if (!Array.isArray(pkg.files) || pkg.files.length !== 1 || pkg.files[0] !== 'dist/') {
  fail('package.json#files must publish only dist/');
}
if (!existsSync(runtimeRoot)) fail('dist/ is missing; run bun run build');
for (const relative of [
  'package.json',
  'cli/index.js',
  'cli/commands.json',
  'mcp/index.json',
  'service/index.js',
  'service/server.js',
  'dashboard/index.js',
  'botmux-build/stamp',
]) {
  if (!existsSync(join(runtimeRoot, relative)) || !statSync(join(runtimeRoot, relative)).isFile()) {
    fail(`dist/${relative} is missing; run bun run build`);
  }
}
assertNoSymlinks(runtimeRoot);

const mcp = readJson(join(runtimeRoot, 'mcp', 'index.json'));
if (mcp.name !== undefined) fail('dist/mcp/index.json must not declare a name; the plugin id is the MCP identity');
if (mcp.transport === 'streamable-http') {
  let url: URL;
  try { url = new URL(mcp.url); } catch { fail('streamable-http MCP config requires a valid url'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('streamable-http MCP url must use http or https');
} else if (mcp.transport === 'stdio') {
  if (JSON.stringify(mcp.command) !== JSON.stringify(['bun', './mcp/server.js'])) {
    fail('template stdio MCP must use ["bun", "./mcp/server.js"]');
  }
  if (!existsSync(join(runtimeRoot, 'mcp', 'server.js')) || !statSync(join(runtimeRoot, 'mcp', 'server.js')).isFile()) {
    fail('dist/mcp/server.js is missing; run bun run build');
  }
} else {
  fail(`unsupported MCP transport: ${mcp.transport}`);
}

const cleanRoot = mkdtempSync(join(tmpdir(), 'botmux-plugin-dist-'));
try {
  cpSync(runtimeRoot, cleanRoot, { recursive: true });
  const cleanCli = join(cleanRoot, 'cli', 'index.js');
  const cleanCommands = readJson(join(cleanRoot, 'cli', 'commands.json')).commands ?? [];
  const mod = await import(`${pathToFileURL(cleanCli).href}?t=${Date.now()}`);
  const handlers = mod.default ?? mod;
  for (const command of cleanCommands) {
    const handler = handlers?.[command.name];
    if (typeof handler !== 'function' && typeof handler?.run !== 'function') {
      fail(`dist/cli/commands.json declares ${command.name}, but dist/cli/index.js has no handler`);
    }
  }
  const service = await import(`${pathToFileURL(join(cleanRoot, 'service', 'index.js')).href}?t=${Date.now()}`);
  if (service.default?.pm2?.script !== './service/server.js') fail('standalone service definition is invalid');

  if (mcp.transport === 'stdio') {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'template-test', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ];
    // Only the directory containing the current Bun executable is on PATH. This
    // exercises the literal descriptor command without relying on a Node runtime.
    const probe = spawnSync('bun', ['./mcp/server.js'], {
      cwd: cleanRoot,
      input: `${requests.map(request => JSON.stringify(request)).join('\n')}\n`,
      env: { PATH: dirname(process.execPath), HOME: cleanRoot },
      encoding: 'utf-8',
      timeout: 5_000,
    });
    if (probe.status !== 0) fail(`template MCP initialize probe failed: ${probe.stderr}`);
    const responses = (probe.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    if (responses[0]?.id !== 1 || responses[0]?.result?.serverInfo?.name !== pkg.botmux.id
      || responses[1]?.id !== 2 || !Array.isArray(responses[1]?.result?.tools)) {
      fail('template MCP server did not return valid initialize and tools/list responses');
    }
  }
  await probeService(cleanRoot);
} finally {
  rmSync(cleanRoot, { recursive: true, force: true });
}

console.log('generated Bun TypeScript plugin validation passed (standalone dist, MCP transport, service health)');
