import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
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

function render(value: string, field: string): string {
  return value.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g, (_match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, name)) fail(`unknown template variable ${name} in ${field}`);
    return variables[name as keyof Variables];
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

function runBun(args: string[]): string {
  const result = spawnSync(process.execPath, args, {
    cwd: generated,
    encoding: 'utf-8',
    timeout: 180_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  if (result.status !== 0) {
    fail(`bun ${args.join(' ')} failed (${result.status}):\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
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
      prepublishOnly: 'bun test',
    });
    expect(pkg.devDependencies).toEqual({ '@types/bun': '1.5.0' });
    expect(pkg.files).toEqual(['dist/']);
    expect(pkg.publishConfig).toEqual({ registry: 'https://registry.npmjs.org/', access: 'public' });
    for (const output of outputs.keys()) {
      const resolved = resolve(generated, output);
      expect(resolved === generated || resolved.startsWith(`${generated}${sep}`)).toBe(true);
    }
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
});
