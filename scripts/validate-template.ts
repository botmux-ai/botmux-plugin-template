import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const templateDir = join(root, 'template');
const variables = {
  pluginId: 'template-plugin',
  packageName: '@botmux-ai/plugin-template-plugin',
  repoName: 'botmux-plugin-template-plugin',
  displayName: 'Template Plugin',
  commandPrefix: 'template-plugin:',
  envPrefix: 'BOTMUX_PLUGIN_TEMPLATE_PLUGIN',
};
type Variables = typeof variables;
const outputs = new Map<string, string>();
let sandbox: string;
let generated: string;

function fail(message: string): never {
  throw new Error(message);
}

function render(value: string, field: string, values: Variables = variables): string {
  return value.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g, (_match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, name)) fail(`unknown template variable ${name} in ${field}`);
    return values[name as keyof Variables];
  });
}

function renderValue(value: unknown, field: string): unknown {
  if (typeof value === 'string') return render(value, field);
  if (Array.isArray(value)) return value.map((entry, index) => renderValue(entry, `${field}[${index}]`));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderValue(entry, `${field}.${key}`)]));
}

function outputPath(output: string): string {
  const platformPath = output.split('/').join(sep);
  if (!platformPath || isAbsolute(platformPath) || platformPath === '..' || platformPath.startsWith(`..${sep}`)) {
    fail(`invalid output path: ${output}`);
  }
  return join(generated, platformPath);
}

function registerOutput(output: string, source: string): void {
  if (output === 'package.json') fail('template/package.json is reserved; use template.json#package');
  const previous = outputs.get(output);
  if (previous) fail(`output collision: ${output} from ${previous} and ${source}`);
  outputs.set(output, source);
}

function visit(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const sourcePath = join(dir, entry.name);
    const sourceRelative = relative(templateDir, sourcePath).split(sep).join('/');
    if (entry.isSymbolicLink()) fail(`symlink not allowed: ${sourceRelative}`);
    let output = render(sourceRelative, `path:${sourceRelative}`);
    const templateFile = entry.isFile() && output.endsWith('.tmpl');
    if (templateFile) output = output.slice(0, -'.tmpl'.length);
    if (output === 'gitignore') output = '.gitignore';
    registerOutput(output, sourceRelative);
    const destination = outputPath(output);
    if (entry.isDirectory()) {
      mkdirSync(destination, { recursive: true, mode: statSync(sourcePath).mode });
      visit(sourcePath);
    } else if (entry.isFile()) {
      mkdirSync(dirname(destination), { recursive: true });
      if (templateFile) {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(sourcePath));
        writeFileSync(destination, render(source, `file:${sourceRelative}`), { mode: statSync(sourcePath).mode });
      } else {
        copyFileSync(sourcePath, destination);
      }
    }
  }
}

function renderProject(): void {
  sandbox = mkdtempSync(join(tmpdir(), 'botmux-template-validation-'));
  generated = join(sandbox, variables.repoName);
  mkdirSync(generated, { recursive: true });
  visit(templateDir);
  const definition = JSON.parse(readFileSync(join(root, 'template.json'), 'utf-8'));
  const packageTemplate = renderValue(definition.package, 'template.package') as Record<string, any>;
  const { name: _name, keywords: rawKeywords, botmux: rawBotmux, ...rest } = packageTemplate;
  const keywords = Array.isArray(rawKeywords) ? rawKeywords.filter(value => typeof value === 'string') : [];
  if (!keywords.includes('botmux-plugin')) keywords.push('botmux-plugin');
  writeFileSync(join(generated, 'package.json'), `${JSON.stringify({
    name: variables.packageName,
    ...rest,
    keywords,
    botmux: { ...rawBotmux, id: variables.pluginId, displayName: variables.displayName },
  }, null, 2)}\n`);
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function runCommand(command: string, args: string[]): CommandResult {
  const result = spawnSync(command, args, {
    cwd: generated,
    encoding: 'utf-8',
    timeout: 180_000,
    env: { ...process.env, NO_COLOR: '1', npm_config_registry: 'https://registry.npmjs.org/' },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { error: result.error } : {}),
  };
}

function runBun(args: string[]): string {
  const result = runCommand(process.execPath, args);
  if (result.status !== 0) {
    fail(`bun ${args.join(' ')} failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return `${result.stdout}${result.stderr}`;
}

function ensureBuilt(): void {
  // Each filesystem attack test owns its starting state; none relies on an
  // earlier test having successfully produced dist/.
  runBun(['install']);
  runBun(['run', 'build']);
}

function expectBuildFailure(): void {
  const result = runCommand(process.execPath, ['run', 'build']);
  expect(result.status, `${result.stdout}${result.stderr}`).not.toBe(0);
  expect(`${result.stdout}${result.stderr}`).toContain('plugin build does not allow symlinks');
}

function makeExternalSentinel(): { root: string; file: string; content: string } {
  const externalRoot = mkdtempSync(join(sandbox, 'outside-'));
  const file = join(externalRoot, 'sentinel.txt');
  const content = 'external sentinel\nmust remain byte-identical\n';
  writeFileSync(file, content);
  return { root: externalRoot, file, content };
}

beforeAll(() => {
  if (!existsSync(join(root, 'template.json'))) fail('template.json is missing');
  if (!existsSync(templateDir)) fail('template/ is missing');
  renderProject();
});

afterAll(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

describe('official Bun 1.5 TypeScript template', () => {
  test('renders the complete native TypeScript project without legacy build tooling', () => {
    const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
    expect(rootPackage.packageManager).toBe('bun@1.5.0');
    expect(rootPackage.publishConfig).toEqual({ registry: 'https://registry.npmjs.org/', access: 'public' });
    const lockText = readFileSync(join(root, 'bun.lock'), 'utf-8');
    for (const match of lockText.matchAll(/"https?:\/\/[^\"]+"/g)) {
      expect(JSON.parse(match[0]).startsWith('https://registry.npmjs.org/')).toBe(true);
    }
    const required = [
      'README.md', '.gitignore', 'tsconfig.json',
      'scripts/build.ts', 'scripts/validate.ts',
      'src/cli/index.ts', 'src/dashboard/index.ts',
      'src/mcp/index.ts', 'src/mcp/server.ts',
      'src/service/index.ts', 'src/service/server.ts',
      'test/plugin.test.ts', 'skills/template-plugin/SKILL.md',
    ];
    for (const output of required) expect(outputs.has(output)).toBe(true);
    expect([...outputs.keys()].some(output => /\.mjs$|\.js(?:\.tmpl)?$/.test(output))).toBe(false);
    const pkg = JSON.parse(readFileSync(join(generated, 'package.json'), 'utf-8'));
    expect(pkg.packageManager).toBe('bun@1.5.0');
    expect(pkg.scripts).toMatchObject({
      typecheck: 'bun check',
      build: 'bun run scripts/build.ts',
      validate: 'bun run scripts/validate.ts',
      test: 'bun run typecheck && bun run build && bun run validate && bun test',
      prepublishOnly: 'bun run test',
    });
    expect(pkg.devDependencies).toEqual({ '@types/bun': '1.5.0' });
    expect(pkg.files).toEqual(['dist/']);
    expect(pkg.publishConfig).toEqual({ registry: 'https://registry.npmjs.org/', access: 'public' });
    for (const output of outputs.keys()) {
      const resolved = resolve(generated, output);
      expect(resolved === generated || resolved.startsWith(`${generated}${sep}`)).toBe(true);
    }
  });

  test('keeps hyphenated and underscored plugin Skill names valid and distinct', () => {
    const skillTemplate = readFileSync(join(templateDir, 'skills', '{{pluginId}}', 'SKILL.md.tmpl'), 'utf-8');
    const names = ['dot-plugin', 'dot_plugin'].map(pluginId => {
      const rendered = render(skillTemplate, `skill-test:${pluginId}`, { ...variables, pluginId });
      return rendered.split(/\r?\n/).find(line => line.startsWith('name: '))?.slice('name: '.length);
    });
    expect(names).toEqual(['dot-plugin-skill', 'dot_plugin-skill']);
    expect(new Set(names).size).toBe(2);
    // Exact public contract enforced by Core isValidSkillName().
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$/);
  });

  test('rendered plugin passes bun install and its complete native test chain', () => {
    runBun(['install']);
    expect(existsSync(join(generated, 'bun.lock'))).toBe(true);
    const output = runBun(['run', 'test']);
    expect(output).toContain('generated Bun TypeScript plugin validation passed');
    expect(output).toContain('2 pass');
    for (const relative of [
      'dist/package.json', 'dist/cli/commands.json', 'dist/mcp/index.json',
      'dist/service/server.js', 'dist/botmux-build/stamp',
    ]) {
      expect(existsSync(join(generated, relative))).toBe(true);
    }
  }, 180_000);

  test('npm publish dry-run rebuilds a clean dist and packs the complete runtime', () => {
    rmSync(join(generated, 'dist'), { recursive: true, force: true });
    const result = runCommand('npm', ['publish', '--dry-run', '--json']);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as Record<string, { files?: Array<{ path: string }> }>;
    const packed = Object.values(report)[0]!;
    const files = new Set((packed.files ?? []).map(file => file.path));
    for (const relative of [
      'dist/cli/index.js', 'dist/cli/commands.json', 'dist/mcp/index.json',
      'dist/mcp/server.js', 'dist/service/index.js', 'dist/service/server.js',
      'dist/dashboard/index.js', 'dist/botmux-build/stamp',
    ]) {
      expect(files.has(relative)).toBe(true);
      expect(existsSync(join(generated, relative))).toBe(true);
    }
  }, 180_000);

  test('validates streamable HTTP without executing browser Dashboard code', () => {
    const mcpSource = join(generated, 'src', 'mcp', 'index.ts');
    const dashboardSource = join(generated, 'src', 'dashboard', 'index.ts');
    const originalMcp = readFileSync(mcpSource, 'utf-8');
    const originalDashboard = readFileSync(dashboardSource, 'utf-8');
    try {
      writeFileSync(mcpSource, "export default { transport: 'streamable-http' as const, url: 'https://example.com/mcp' };\n");
      writeFileSync(dashboardSource, "document.body.dataset.templateExecuted = 'yes';\nexport default function Dashboard(): string { return document.body.dataset.templateExecuted ?? ''; }\n");
      runBun(['run', 'build']);
      const output = runBun(['run', 'validate']);
      expect(output).toContain('MCP transport');
    } finally {
      writeFileSync(mcpSource, originalMcp);
      writeFileSync(dashboardSource, originalDashboard);
      runBun(['run', 'build']);
    }
  }, 180_000);

  test('rejects dist as a symlink without modifying its external target', () => {
    ensureBuilt();
    const dist = join(generated, 'dist');
    const saved = join(sandbox, 'saved-dist-root');
    const external = makeExternalSentinel();
    renameSync(dist, saved);
    symlinkSync(external.root, dist, 'dir');
    try {
      expectBuildFailure();
      expect(readFileSync(external.file, 'utf-8')).toBe(external.content);
      expect(readdirSync(external.root)).toEqual(['sentinel.txt']);
    } finally {
      unlinkSync(dist);
      renameSync(saved, dist);
      rmSync(external.root, { recursive: true, force: true });
    }
  }, 180_000);

  test('rejects botmux-build as a symlink without modifying its external target', () => {
    ensureBuilt();
    const stamp = join(generated, 'dist', 'botmux-build');
    const saved = join(sandbox, 'saved-stamp-root');
    const external = makeExternalSentinel();
    renameSync(stamp, saved);
    symlinkSync(external.root, stamp, 'dir');
    try {
      expectBuildFailure();
      expect(readFileSync(external.file, 'utf-8')).toBe(external.content);
      expect(readdirSync(external.root)).toEqual(['sentinel.txt']);
    } finally {
      unlinkSync(stamp);
      renameSync(saved, stamp);
      rmSync(external.root, { recursive: true, force: true });
    }
  }, 180_000);

  test('atomically replaces a hardlinked stamp without overwriting the external inode', () => {
    ensureBuilt();
    const stampDir = join(generated, 'dist', 'botmux-build');
    const stampPath = join(stampDir, 'stamp');
    const previousStamp = readFileSync(stampPath, 'utf-8');
    const external = makeExternalSentinel();
    rmSync(stampPath);
    linkSync(external.file, stampPath);
    expect(statSync(stampPath).ino).toBe(statSync(external.file).ino);
    try {
      runBun(['run', 'build']);
      expect(readFileSync(external.file, 'utf-8')).toBe(external.content);
      expect(readFileSync(stampPath, 'utf-8')).not.toBe(external.content);
      expect(statSync(stampPath).ino).not.toBe(statSync(external.file).ino);
      expect(readdirSync(stampDir)).toEqual(['stamp']);
    } finally {
      if (existsSync(stampPath) && existsSync(external.file)
        && statSync(stampPath).ino === statSync(external.file).ino) {
        unlinkSync(stampPath);
        writeFileSync(stampPath, previousStamp);
      }
      rmSync(external.root, { recursive: true, force: true });
    }
  }, 180_000);

  test('rejects a dist symlink introduced after the initial output check', async () => {
    ensureBuilt();
    const buildScript = join(generated, 'scripts', 'build.ts');
    const originalBuild = readFileSync(buildScript, 'utf-8');
    const ready = join(sandbox, 'late-swap-ready');
    const proceed = join(sandbox, 'late-swap-continue');
    const instrumented = originalBuild.replace(
      '  swapDistAtomically(stagingDir);',
      `  writeFileSync(${JSON.stringify(ready)}, 'ready');\n  for (let attempt = 0; attempt < 2000 && !existsSync(${JSON.stringify(proceed)}); attempt++) await Bun.sleep(5);\n  swapDistAtomically(stagingDir);`,
    );
    expect(instrumented).not.toBe(originalBuild);
    const dist = join(generated, 'dist');
    const saved = join(sandbox, 'saved-late-swap-dist');
    const external = makeExternalSentinel();
    let swapped = false;
    writeFileSync(buildScript, instrumented);
    const child = spawn(process.execPath, ['run', 'build'], {
      cwd: generated,
      env: { ...process.env, NO_COLOR: '1', npm_config_registry: 'https://registry.npmjs.org/' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    try {
      let reachedSwap = false;
      for (let attempt = 0; attempt < 1000; attempt++) {
        if (existsSync(ready)) { reachedSwap = true; break; }
        if (child.exitCode !== null) break;
        await Bun.sleep(10);
      }
      if (!reachedSwap) fail(`instrumented build did not reach swap: ${output}`);
      renameSync(dist, saved);
      symlinkSync(external.root, dist, 'dir');
      swapped = true;
      const exitResult = new Promise<number | null>((resolveExit, reject) => {
        const timeout = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`late-swap build timed out: ${output}`));
        }, 15_000);
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('exit', code => { clearTimeout(timeout); resolveExit(code); });
      });
      writeFileSync(proceed, 'continue');
      const status = await exitResult;
      expect(status, output).not.toBe(0);
      expect(output).toContain('plugin build does not allow symlinks');
      expect(readFileSync(external.file, 'utf-8')).toBe(external.content);
      expect(readdirSync(external.root)).toEqual(['sentinel.txt']);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        if (!existsSync(proceed)) writeFileSync(proceed, 'continue');
        child.kill('SIGKILL');
        await new Promise<void>(resolveExit => child.once('exit', () => resolveExit()));
      }
      writeFileSync(buildScript, originalBuild);
      if (swapped) {
        unlinkSync(dist);
        renameSync(saved, dist);
      }
      rmSync(ready, { force: true });
      rmSync(proceed, { force: true });
      rmSync(external.root, { recursive: true, force: true });
    }
  }, 180_000);

  test('keeps descriptions attached directly to function command handlers', () => {
    const cliSource = join(generated, 'src', 'cli', 'index.ts');
    const original = readFileSync(cliSource, 'utf-8');
    try {
      writeFileSync(cliSource, `${original}\nconst describedFunction = Object.assign(() => 'ok', { description: 'Function handler description.' });\n(commands as Record<string, unknown>)['template-plugin:function-description'] = describedFunction;\n`);
      runBun(['run', 'build']);
      const index = JSON.parse(readFileSync(join(generated, 'dist', 'cli', 'commands.json'), 'utf-8'));
      const command = index.commands.find((entry: { name: string }) => entry.name === 'template-plugin:function-description');
      expect(command?.description).toBe('Function handler description.');
    } finally {
      writeFileSync(cliSource, original);
    }
  }, 180_000);
});
