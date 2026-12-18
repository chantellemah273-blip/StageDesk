#!/usr/bin/env node
/** Cross-platform dev launcher: runs the gateway and Vite dev server together. */
import '../server/env-loader.mjs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const children = [];
let stopping = false;

function run(label, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32' && command === npm,
    ...options,
  });
  children.push(child);
  child.on('error', (error) => {
    console.error(`[dev] failed to start ${label}:`, error.message);
    stop(1);
  });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    console.log(`[dev] ${label} exited (${code ?? signal})`);
    stop(code ?? 1);
  });
  return child;
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try { child.kill(); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(code), 300).unref();
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

console.log('[dev] Starting StageDesk gateway (http://127.0.0.1:3308) and web dev server...');
run('gateway', process.execPath, [path.join('server', 'server.mjs')]);
run('web', npm, ['--prefix', 'web', 'run', 'dev']);
