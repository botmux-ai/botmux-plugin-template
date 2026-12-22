import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(scriptsDir);
const sourceRoot = join(repoRoot, 'src');
const outputRoot = join(repoRoot, 'dist');
const stampDirName = 'botmux-build';
const CODE_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type CommandHandler = (((ctx: unknown) => unknown) & { description?: string })
  | { run(ctx: unknown): unknown; description?: string };

function lstatIfExists(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function assertNoSymlinks(path: string): void {
  const stat = lstatIfExists(path);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks: ${path}`);
  if (!stat.isDirectory()) return;
  for (const name of readdirSync(path)) assertNoSymlinks(join(path, name));
}

function assertExistingOutputSafety(): void {
  // Check the root and the preserved stamp tree before every filesystem mutation.
  // lstat (not existsSync) also rejects broken symlinks and never follows targets.
  assertNoSymlinks(outputRoot);
  assertNoSymlinks(join(outputRoot, stampDirName));
}

function copyStaticFiles(source: string, target: string): void {
  const stat = lstatIfExists(source);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error(`plugin build does not allow symlinks: ${source}`);
  if (stat.isFile()) {
    if (CODE_EXTENSIONS.has(extname(source))) return;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target);
    return;
  }
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) copyStaticFiles(join(source, name), join(target, name));
}

function assertJsonValue(value: unknown, path = 'mcp'): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertJsonValue(entry, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, entry] of Object.entries(value)) assertJsonValue(entry, `${path}.${key}`);
    return;
  }
  throw new Error(`${path} must contain JSON-serializable values only`);
}

async function bundle(source: string, output: string, target: 'bun' | 'browser'): Promise<void> {
  if (!existsSync(source)) return;
  mkdirSync(dirname(output), { recursive: true });
  const result = await Bun.build({
    entrypoints: [source],
    outdir: dirname(output),
    naming: basename(output),
    target,
    format: 'esm',
    packages: 'bundle',
    splitting: false,
    sourcemap: 'none',
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error(`Bun.build failed for ${source}`);
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function generateMcpIndex(stagingDir: string): Promise<void> {
  const sourceEntry = join(sourceRoot, 'mcp', 'index.ts');
  if (!existsSync(sourceEntry)) return;
  const mod = await import(`${pathToFileURL(sourceEntry).href}?t=${Date.now()}`);
  const config: unknown = mod.default ?? mod;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('src/mcp/index.ts must default-export one MCP config object');
  }
  assertJsonValue(config);
  const mcpConfig = config as { [key: string]: JsonValue };
  const transport = mcpConfig.transport ?? 'stdio';
  if (transport === 'stdio') {
    if (!Array.isArray(mcpConfig.command) || mcpConfig.command.length === 0
      || mcpConfig.command.some(part => typeof part !== 'string' || !part.trim())) {
      throw new Error('stdio MCP config requires a non-empty string command array');
    }
  } else if (transport === 'streamable-http') {
    let url: URL;
    try { url = new URL(String(mcpConfig.url)); } catch { throw new Error('streamable-http MCP config requires a valid url'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('streamable-http MCP url must use http or https');
  } else {
    throw new Error(`unsupported MCP transport: ${String(transport)}`);
  }
  writeJson(join(stagingDir, 'mcp', 'index.json'), { ...mcpConfig, transport });
}

async function generateCliCommandIndex(stagingDir: string): Promise<void> {
  const cliEntry = join(stagingDir, 'cli', 'index.js');
  if (!existsSync(cliEntry)) return;
  const mod = await import(`${pathToFileURL(cliEntry).href}?t=${Date.now()}`);
  const handlers: unknown = mod.default ?? mod;
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new Error('src/cli/index.ts must default-export a command handler object');
  }
  const commands = Object.entries(handlers).map(([name, rawHandler]) => {
    const handler = rawHandler as CommandHandler;
    if (!/^[a-z][a-z0-9._:-]{0,63}$/.test(name)) throw new Error(`invalid plugin command name: ${name}`);
    if (typeof handler !== 'function' && typeof handler?.run !== 'function') {
      throw new Error(`command handler must be a function or { run() }: ${name}`);
    }
    const description = typeof handler.description === 'string' && handler.description.trim()
      ? handler.description.trim()
      : undefined;
    return { name, ...(description ? { description } : {}) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  writeJson(join(stagingDir, 'cli', 'commands.json'), { schemaVersion: 1, commands });
}

function swapDistAtomically(stagingDir: string): void {
  assertExistingOutputSafety();
  if (!lstatIfExists(outputRoot)) mkdirSync(outputRoot);
  const backupDir = join(repoRoot, `.dist-previous-${process.pid}-${Date.now()}`);
  // Non-recursive creation fails on any pre-existing path, including a symlink.
  mkdirSync(backupDir);
  const movedOut: string[] = [];
  const movedIn: string[] = [];
  let committed = false;

  try {
    for (const name of readdirSync(outputRoot)) {
      if (name === stampDirName) continue;
      renameSync(join(outputRoot, name), join(backupDir, name));
      movedOut.push(name);
    }
    for (const name of readdirSync(stagingDir)) {
      renameSync(join(stagingDir, name), join(outputRoot, name));
      movedIn.push(name);
    }
    const stampDir = join(outputRoot, stampDirName);
    assertNoSymlinks(stampDir);
    if (!lstatIfExists(stampDir)) mkdirSync(stampDir);
    // Commit by renaming a fresh same-directory inode. Besides making the stamp
    // replacement atomic, rename severs any pre-existing stamp hardlink instead
    // of truncating and overwriting an external inode.
    const stampPath = join(stampDir, 'stamp');
    const stampTemp = join(stampDir, `.stamp-${process.pid}-${Date.now()}.tmp`);
    try {
      writeFileSync(stampTemp, `${Date.now()}\n`, { encoding: 'utf8', flag: 'wx' });
      renameSync(stampTemp, stampPath);
      committed = true;
    } finally {
      rmSync(stampTemp, { force: true });
    }
  } finally {
    if (!committed) {
      for (const name of movedIn) rmSync(join(outputRoot, name), { recursive: true, force: true });
      for (const name of movedOut) {
        if (existsSync(join(backupDir, name))) renameSync(join(backupDir, name), join(outputRoot, name));
      }
    }
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  }
}

assertExistingOutputSafety();
const stagingDir = join(repoRoot, `.dist-next-${process.pid}-${Date.now()}`);
mkdirSync(stagingDir);
try {
  writeJson(join(stagingDir, 'package.json'), { private: true, type: 'module' });
  await Promise.all([
    bundle(join(sourceRoot, 'cli', 'index.ts'), join(stagingDir, 'cli', 'index.js'), 'bun'),
    bundle(join(sourceRoot, 'mcp', 'server.ts'), join(stagingDir, 'mcp', 'server.js'), 'bun'),
    bundle(join(sourceRoot, 'service', 'index.ts'), join(stagingDir, 'service', 'index.js'), 'bun'),
    bundle(join(sourceRoot, 'service', 'server.ts'), join(stagingDir, 'service', 'server.js'), 'bun'),
    bundle(join(sourceRoot, 'dashboard', 'index.ts'), join(stagingDir, 'dashboard', 'index.js'), 'browser'),
  ]);
  for (const surface of ['cli', 'mcp', 'service', 'dashboard']) {
    copyStaticFiles(join(sourceRoot, surface), join(stagingDir, surface));
  }
  copyStaticFiles(join(repoRoot, 'skills'), join(stagingDir, 'skills'));
  await generateCliCommandIndex(stagingDir);
  await generateMcpIndex(stagingDir);
  assertNoSymlinks(stagingDir);
  swapDistAtomically(stagingDir);
  console.log('Built self-contained Bun TypeScript plugin into dist/ (atomic stamp updated).');
} catch (error) {
  rmSync(stagingDir, { recursive: true, force: true });
  throw error;
}
