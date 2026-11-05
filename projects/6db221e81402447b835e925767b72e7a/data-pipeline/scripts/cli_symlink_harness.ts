import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type CliResult = { status: number | null; stdout: string; stderr: string; script: string };

/**
 * Invoke a data-pipeline CLI through a directory symlink and through its real path.
 * The symlink reproduces the macOS /tmp -> /private/tmp mismatch on Linux.
 * Network user-agents are stripped. blockFetch refuses live fetches in the child.
 */
export function runCliBothWays(scriptUrl: URL, args: string[] = [], blockFetch = false): { root: string; linked: CliResult; direct: CliResult } {
  const root = mkdtempSync(resolve(tmpdir(), 'cli-guard-'));
  const script = fileURLToPath(scriptUrl);
  const alias = resolve(root, 'linked');
  symlinkSync(resolve(dirname(script), '..'), alias, 'dir');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SEC_USER_AGENT;
  delete env.WIKIDATA_USER_AGENT;
  const nodeArgs: string[] = [];
  if (blockFetch) {
    const preload = resolve(root, 'block-fetch.mjs');
    writeFileSync(preload, 'globalThis.fetch = async () => { throw new Error("network blocked by cli regression test"); };\n');
    env.NODE_USE_ENV_PROXY = '1';
    env.HTTP_PROXY = 'http://127.0.0.1:9';
    env.HTTPS_PROXY = 'http://127.0.0.1:9';
    nodeArgs.push('--import', preload);
  }
  const spawn = (path: string): CliResult => {
    const result = spawnSync(process.execPath, [...nodeArgs, path, ...args], { cwd: root, env, encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', script: path };
  };
  return { root, linked: spawn(resolve(alias, 'scripts', basename(script))), direct: spawn(script) };
}

export function cleanupCliRun(root: string): void {
  rmSync(root, { recursive: true, force: true });
}
