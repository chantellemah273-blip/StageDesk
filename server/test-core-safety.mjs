import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AigcService, JOB_PRIORITY } from './aigc.mjs';
import { AssetIndex, publicJobs } from './assets.mjs';
import { GpuLeaseManager } from './gpu-lease.mjs';
import { QwenProvider } from './providers.mjs';
import { planVideoChainPrompts } from './video-chain.mjs';
import { complete } from './canvas-agent/deepseek-client.mjs';

const jobIds = new Map();
const jid = label => { if (!jobIds.has(label)) jobIds.set(label, randomUUID()); return jobIds.get(label); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, description, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(15);
  }
  assert.fail('Timed out waiting for ' + description);
}

class FakeComfy {
  constructor() {
    this.externalBusy = false;
    this.pending = [];
    this.running = [];
    this.history = {};
    this.prompts = [];
    this.cancelCalls = [];
    this.cancelFails = false;
    this.dispatchFails = false;
    this.postResponseLost = false;
    this.nextPrompt = 0;
  }
  queue() {
    return {
      queue_running: [...(this.externalBusy ? [[0, 'external-job', {}, {}]] : []), ...this.running],
      queue_pending: [...this.pending]
    };
  }
  async fetch(url, options = {}) {
    const route = new URL(url).pathname + new URL(url).search;
    let body;
    if (route === '/queue') body = this.queue();
    else if (route === '/prompt') {
      if (this.dispatchFails) throw new Error('injected dispatch error');
      const request = JSON.parse(options.body);
      const promptId = 'prompt-' + ++this.nextPrompt;
      this.prompts.push({ promptId, clientId: request.client_id });
      this.pending.push([0, promptId, request.prompt, { client_id: request.client_id }]);
      if (this.postResponseLost) throw new Error('injected lost POST response');
      body = { prompt_id: promptId };
    } else if (route.startsWith('/history/')) {
      const id = decodeURIComponent(route.slice('/history/'.length));
      body = this.history[id] ? { [id]: this.history[id] } : {};
    } else if (route.startsWith('/history?')) body = this.history;
    else if (route.startsWith('/api/jobs/') && route.endsWith('/cancel')) {
      const id = decodeURIComponent(route.slice('/api/jobs/'.length, -'/cancel'.length));
      this.cancelCalls.push(id);
      if (this.cancelFails) throw new Error('injected provider interrupt failure');
      const had = [...this.pending, ...this.running].some(row => row[1] === id);
      this.pending = this.pending.filter(row => row[1] !== id);
      this.running = this.running.filter(row => row[1] !== id);
      body = { cancelled: had };
    } else throw new Error('Unexpected fake Comfy route: ' + route);
    return { ok: true, text: async () => JSON.stringify(body) };
  }
  finish(id, status = 'error') {
    const item = [...this.pending, ...this.running].find(row => row[1] === id);
    this.pending = this.pending.filter(row => row[1] !== id);
    this.running = this.running.filter(row => row[1] !== id);
    this.history[id] = {
      prompt: item || [0, id, {}, {}],
      status: { completed: true, status_str: status, messages: status === 'error' ? [['execution_error', {}]] : [] },
      outputs: {}
    };
  }
}

function fixture(t, { schedulerIntervalMs = 20 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-core-safety-'));
  const fake = new FakeComfy();
  const dbFile = path.join(dir, 'assets.sqlite');
  const services = [];
  const service = () => {
    const svc = new AigcService(path.join(dir, 'runs'), {
      dbFile, live: true, fetcher: fake.fetch.bind(fake), schedulerIntervalMs,
      unknownDispatchGraceMs: 80, providerMissingGraceMs: 80
    });
    services.push(svc);
    return svc;
  };
  t.after(async () => {
    for (const svc of services) svc.stopScheduler();
    await sleep(50);
    await Promise.allSettled(services.flatMap(svc => [...svc.monitors.values()]));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbFile, fake, service };
}

const seedJob = (service, id, status = 'queued', promptId = null, createdAt = new Date().toISOString()) =>
  service.save({ job_id: jid(id), type: 'generate_image', status, prompt_id: promptId,
    created_at: createdAt, request: { prompt: id }, source_scope: 'work' });

test('single GPU lease stops a resident LLM before Comfy and TTS, and never preempts active inference', async t => {
  const calls = [];
  let resident = true, busy = false;
  const lease = new GpuLeaseManager({
    detectLlmRunning: () => resident,
    stopLlm: async () => { calls.push('stop'); resident = false; },
    startLlm: async () => { calls.push('start'); resident = true; return { served: 'qwen' }; },
    freeComfy: async signal => { calls.push(signal ?? 'free'); },
    isGpuBusy: () => busy
  });
  t.after(() => lease.stop());
  await lease.acquireForComfy({ freeComfy: true });
  assert.equal(lease.status().owner, 'comfy');
  assert.deepEqual(calls, ['stop', 'free']);
  busy = true;
  assert.deepEqual(await lease.acquireForLocalLlm(), { acquired: false, reason: 'GPU_BUSY' });
  assert.deepEqual(calls, ['stop', 'free']);
  busy = false;
  assert.equal((await lease.acquireForLocalLlm()).served, 'qwen');
  const { signal } = new AbortController();
  const handoff = lease.acquireForTts({ signal });
  await sleep(5);
  assert.deepEqual(calls, ['stop', 'free', 'free', 'start']);
  lease.touchLlm();
  await handoff;
  assert.equal(lease.status().owner, 'tts');
  assert.deepEqual(calls, ['stop', 'free', 'free', 'start', 'stop', signal]);
  assert.deepEqual(await lease.acquireForLocalLlm(), { acquired: false, reason: 'GPU_BUSY' });
  lease.release('tts');
  assert.equal(lease.status().owner, 'idle');
});

test('startup reconciliation removes a resident orphan and leaves LLMs serving active requests alone', async t => {
  let resident = true;
  const calls = [];
  const lease = new GpuLeaseManager({
    detectLlmRunning: () => { calls.push('detect'); return resident; },
    stopLlm: () => { calls.push('stop'); resident = false; },
    startLlm: () => { calls.push('start'); resident = true; return { served: 'qwen' }; },
  });
  t.after(() => lease.stop());
  await Promise.all([lease.reconcileStartup(), lease.reconcileStartup()]);
  assert.deepEqual(calls, ['detect', 'stop', 'detect']);
  assert.equal(resident, false);
  assert.equal(lease.status().owner, 'idle');

  await lease.acquireForLocalLlm();
  await lease.reconcileStartup();
  assert.deepEqual(calls, ['detect', 'stop', 'detect', 'start']);
  assert.equal(resident, true);
  lease.touchLlm();
  await until(() => !resident, 'immediate LLM sleep');
  lease.stop();
  await lease.reconcileStartup();
  assert.deepEqual(calls, ['detect', 'stop', 'detect', 'start', 'stop']);
});

test('graceful shutdown waits for active inference and prevents a new LLM start', async () => {
  const calls = [];
  const lease = new GpuLeaseManager({
    startLlm: () => { calls.push('start'); return { served: 'qwen' }; },
    stopLlm: () => { calls.push('stop'); },
  });
  assert.equal((await lease.acquireForLocalLlm()).acquired, true);
  const closing = lease.shutdown();
  assert.equal((await lease.acquireForLocalLlm()).acquired, false);
  assert.deepEqual(calls, ['start']);
  lease.touchLlm();
  await closing;
  assert.deepEqual(calls, ['start', 'stop']);
  assert.deepEqual(lease.status(), { owner: 'idle', llm_idle_ms: 0, llm_sleep_scheduled: false });
});

test('canvas model calls to port 8316 release the lease on network failure and cancellation during startup', async () => {
  const calls = [];
  const lease = new GpuLeaseManager({
    startLlm: () => { calls.push('start'); return { served: 'qwen' }; },
    stopLlm: () => { calls.push('stop'); },
  });
  const config = { model: 'deepseek-flash', reasoning_effort: 'none', base_url: 'http://127.0.0.1:8316/v1', api_key: 'test' };
  const messages = [{ role: 'user', content: 'test' }];
  const options = {
    ensureLocalLlm: input => lease.acquireForLocalLlm(input),
    onLocalLlmUsed: () => lease.touchLlm(),
    fetchImpl: async (url, request) => {
      assert.equal(url, config.base_url + '/chat/completions');
      assert.equal(JSON.parse(request.body).model, 'qwen');
      calls.push('inference');
      throw new Error('network failure');
    },
  };
  await assert.rejects(complete(config, messages, options), { code: 'DIRECTOR_NETWORK' });
  await until(() => lease.status().owner === 'idle', 'LLM sleep after failed request');
  assert.deepEqual(calls, ['start', 'inference', 'stop']);

  const controller = new AbortController();
  await assert.rejects(complete(config, messages, {
    ...options, signal: controller.signal,
    ensureLocalLlm: async input => {
      const acquired = await lease.acquireForLocalLlm(input);
      controller.abort();
      return acquired;
    },
  }), { code: 'DIRECTOR_ABORTED' });
  await until(() => lease.status().owner === 'idle', 'LLM sleep after aborted request');
  assert.deepEqual(calls, ['start', 'inference', 'stop', 'start', 'stop']);
});

test('managed Qwen requests release the lease and video planning falls back immediately while GPU is busy', async t => {
  let busy = false, resident = false, planning = false;
  const order = [];
  const ensureLocalLlm = async ({ timeoutMs }) => {
    order.push(timeoutMs);
    if (busy) return { acquired: false, reason: 'GPU_BUSY' };
    resident = true;
    return { acquired: true, served: 'active-profile' };
  };
  const onLocalLlmUsed = () => order.push('used');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/models')) {
      return resident ? Response.json({ data: [{ id: 'active-profile' }] }) : new Response(null, { status: 503 });
    }
    assert.equal(JSON.parse(options.body).model, 'active-profile');
    order.push('inference');
    return Response.json({ choices: [{ message: { content: planning ? '{"prompts":["抬眼","微笑"]}' : 'ok' } }] });
  });
  const options = { ensureLocalLlm, onLocalLlmUsed, startTimeoutMs: 4321 };
  const baseUrl = 'http://127.0.0.1:8316/v1';
  const provider = new QwenProvider({ ...options, mode: 'auto', baseUrl, canStartLocalLlm: () => true });
  const request = { context: {}, userMessage: 'hello' };
  const standby = await provider.health();
  assert.deepEqual([standby.ready, standby.detail, standby.served_model, resident], [true, 'on_demand', null, false]);
  assert.equal((await provider.chat(request)).content, 'ok');
  planning = true;
  const videoOptions = { ...options, qwenBaseUrl: baseUrl };
  assert.deepEqual((await planVideoChainPrompts({ prompt: '先抬眼，然后微笑' }, videoOptions)).prompts, ['抬眼', '微笑']);
  busy = true;
  await assert.rejects(provider.chat(request), { code: 'GPU_BUSY' });
  assert.equal((await planVideoChainPrompts({ prompt: '先抬眼，然后微笑' }, videoOptions)).mode, 'fallback');
  assert.deepEqual(order, [4321, 'inference', 'used', 4321, 'inference', 'used', 4321, 4321]);
});

test('legacy SQLite jobs default to normal priority and atomic claims honor priority, FIFO and running jobs', async t => {
  const { dbFile, service } = fixture(t);
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`CREATE TABLE jobs (
    job_id TEXT PRIMARY KEY, session_id TEXT, tool TEXT NOT NULL, prompt_id TEXT,
    idempotency_key TEXT UNIQUE, input_asset_ids TEXT, output_asset_ids TEXT, state TEXT NOT NULL,
    request_payload TEXT, error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
  )`);
  const normalId = randomUUID();
  legacy.prepare('INSERT INTO jobs(job_id,tool,state,created_at) VALUES (?, ?, ?, ?)').run(
    normalId, 'generate_image', 'queued', '2020-01-01T00:00:00.000Z'
  );
  legacy.close();
  const svc = service(), other = service();
  svc.stopScheduler();
  assert.equal((await svc.load(normalId)).priority, JOB_PRIORITY.NORMAL);
  const followup = await svc.enqueueGpuJob('generate_image', { priority: JOB_PRIORITY.PIPELINE_FOLLOWUP }, {}, 'mock');
  const olderRetry = await svc.enqueueGpuJob('generate_image', { priority: JOB_PRIORITY.QC_RETRY }, {}, 'mock');
  const newerRetry = await svc.enqueueGpuJob('generate_image', { priority: JOB_PRIORITY.QC_RETRY }, {}, 'mock');
  const index = new AssetIndex(dbFile);
  try {
    index.db.prepare('UPDATE jobs SET created_at=? WHERE job_id=?').run('2020-01-02T00:00:00.000Z', olderRetry.job_id);
    assert.equal(publicJobs([index.getJob(followup.job_id)])[0].priority, JOB_PRIORITY.PIPELINE_FOLLOWUP);
  } finally { index.close(); }
  for (const id of [olderRetry.job_id, newerRetry.job_id, followup.job_id, normalId]) {
    assert.equal(svc.claimNextGpuJob(), id);
    assert.equal(other.claimNextGpuJob(), null, 'another claimant cannot preempt the submitting job');
    const job = await svc.load(id);
    await svc.save({ ...job, status: 'running' });
    assert.equal(other.claimNextGpuJob(), null, 'queued priority cannot preempt a running job');
    await svc.save({ ...job, status: 'completed' });
  }
  await assert.rejects(svc.enqueueGpuJob('generate_image', { priority: 201 }, {}, 'mock'), { code: 'INVALID_JOB_PRIORITY' });
});

test('FIFO: older queued job is claimed before a new submit', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  fake.externalBusy = true;
  await seedJob(svc, 'older', 'queued', null, '2026-01-01T00:00:00.000Z');
  await svc.startScheduler();
  const newer = await svc.generate({ prompt: 'newer' });
  assert.equal(newer.status, 'queued');
  assert.equal(fake.prompts.length, 0);
  fake.externalBusy = false;
  await until(() => fake.prompts.length === 1, 'oldest prompt submission');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('older'));
  assert.equal((await svc.load(newer.job_id)).status, 'queued');
});

test('two Gateway schedulers atomically claim one job once', async t => {
  const { fake, service } = fixture(t);
  const a = service();
  const b = service();
  await seedJob(a, 'once');
  await Promise.all([a.triggerQueueScheduler(), b.triggerQueueScheduler()]);
  await until(() => fake.prompts.length === 1, 'one provider submission');
  await sleep(40);
  assert.equal(fake.prompts.length, 1);
  assert.equal((await a.load(jid('once'))).prompt_id, fake.prompts[0].promptId);
});

test('two Gateway asset indexers return the same persisted asset id', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stagedesk-asset-index-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbFile = path.join(dir, 'assets.sqlite');
  const outputDir = path.join(dir, 'outputs');
  fs.mkdirSync(outputDir, { recursive: true });
  const file = path.join(outputDir, 'shared.png');
  fs.writeFileSync(file, Buffer.from('same-file'));
  const a = new AssetIndex(dbFile, [outputDir]);
  const b = new AssetIndex(dbFile, [outputDir]);
  try {
    const [one, two] = await Promise.all([a.indexFile(file), b.indexFile(file)]);
    assert.equal(one, two);
    assert.equal(a.db.prepare('SELECT COUNT(*) count FROM assets WHERE path=?').get(file).count, 1);
  } finally { a.close(); b.close(); }
});

test('lost provider POST response recovers by client id without resubmitting', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  fake.postResponseLost = true;
  await seedJob(svc, 'ambiguous');
  await svc.startScheduler();
  await until(() => fake.prompts.length === 1, 'first provider acceptance');
  await until(async () => (await svc.load(jid('ambiguous'))).prompt_id === fake.prompts[0].promptId,
    'client id recovery');
  await sleep(50);
  assert.equal(fake.prompts.length, 1);
});

test('startup resumes queued job without a new user request', async t => {
  const { fake, service } = fixture(t);
  const before = service();
  await seedJob(before, 'startup-queued');
  const restarted = service();
  await restarted.startScheduler();
  await until(() => fake.prompts.length === 1, 'startup queued dispatch');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('startup-queued'));
});

test('startup recognizes DB running and provider running without resubmission', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'already-running', 'running', 'provider-A');
  fake.running.push([0, 'provider-A', {}, { client_id: 'aigc-' + jid('already-running') }]);
  await svc.startScheduler();
  await sleep(60);
  assert.equal(fake.prompts.length, 0);
  assert.equal((await svc.load(jid('already-running'))).status, 'running');
});

test('startup reconciles finished failed prompt and advances next job', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'finished', 'running', 'provider-finished', '2026-01-01T00:00:00.000Z');
  await seedJob(svc, 'next', 'queued', null, '2026-01-01T00:00:01.000Z');
  fake.finish('provider-finished');
  await svc.startScheduler();
  await until(() => fake.prompts.length === 1, 'next prompt after recovered failure');
  assert.equal((await svc.load(jid('finished'))).status, 'failed');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('next'));
});

test('provider-completed job without persisted output becomes persistence_error, then advances', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'no-output', 'running', 'provider-no-output', '2026-01-01T00:00:00.000Z');
  await seedJob(svc, 'after-no-output', 'queued', null, '2026-01-01T00:00:01.000Z');
  fake.finish('provider-no-output', 'success');
  await svc.startScheduler();
  await until(() => fake.prompts.length === 1, 'next after persistence error');
  assert.equal((await svc.load(jid('no-output'))).status, 'persistence_error');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('after-no-output'));
});

test('external Comfy queue drain wakes parked job by bounded poll', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  fake.externalBusy = true;
  await seedJob(svc, 'parked');
  await svc.startScheduler();
  await sleep(50);
  assert.equal(fake.prompts.length, 0);
  fake.externalBusy = false;
  await until(() => fake.prompts.length === 1, 'external drain wake');
});

test('provider failure advances the next queued job', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'first', 'queued', null, '2026-01-01T00:00:00.000Z');
  await seedJob(svc, 'second', 'queued', null, '2026-01-01T00:00:01.000Z');
  await svc.startScheduler();
  await until(() => fake.prompts.length === 1, 'first job dispatch');
  fake.finish(fake.prompts[0].promptId);
  await until(() => fake.prompts.length === 2, 'second job dispatch');
  assert.equal((await svc.load(jid('first'))).status, 'failed');
  assert.equal(fake.prompts[1].clientId, 'aigc-' + jid('second'));
});

test('definite dispatch exception releases claim and advances next', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await svc.save({ job_id: jid('bad'), type: 'edit_image', status: 'queued',
    created_at: '2026-01-01T00:00:00.000Z', request: { prompt: 'bad', asset_id: randomUUID() }, source_scope: 'work' });
  await seedJob(svc, 'good', 'queued', null, '2026-01-01T00:00:01.000Z');
  await svc.startScheduler();
  await until(() => fake.prompts.length === 1, 'next after definite dispatch failure');
  assert.equal((await svc.load(jid('bad'))).status, 'failed');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('good'));
});

test('targeted running cancel succeeds only after provider target disappears', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'A', 'running', 'prompt-A');
  fake.running.push([0, 'prompt-A', {}, {}]);
  const result = await svc.cancel(jid('A'));
  assert.equal(result.ok, true);
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(fake.cancelCalls, ['prompt-A']);
  assert.equal((await svc.load(jid('A'))).status, 'cancelled');
});

test('provider interrupt failure leaves running job active', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'A', 'running', 'prompt-A');
  fake.running.push([0, 'prompt-A', {}, {}]);
  fake.cancelFails = true;
  const result = await svc.cancel(jid('A'));
  assert.equal(result.ok, false);
  assert.equal((await svc.load(jid('A'))).status, 'running');
  assert.deepEqual(fake.cancelCalls, ['prompt-A']);
});

test('confirmed interrupt wins a concurrent generic monitor failure', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'interrupt-race', 'running', 'prompt-race');
  fake.running.push([0, 'prompt-race', {}, {}]);
  const normalFetch = fake.fetch.bind(fake);
  svc.fetcher = async (url, options) => {
    const response = await normalFetch(url, options);
    if (new URL(url).pathname === '/api/jobs/prompt-race/cancel') {
      const stale = await svc.load(jid('interrupt-race'));
      stale.status = 'failed';
      stale.error = 'execution_interrupted';
      await svc.save(stale);
    }
    return response;
  };
  assert.equal((await svc.cancel(jid('interrupt-race'))).ok, true);
  assert.equal((await svc.load(jid('interrupt-race'))).status, 'cancelled');
});

test('cancel A never interrupts B or uses global interrupt', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'A', 'queued', 'prompt-A');
  await seedJob(svc, 'B', 'running', 'prompt-B');
  fake.pending.push([0, 'prompt-A', {}, {}]);
  fake.running.push([0, 'prompt-B', {}, {}]);
  const result = await svc.cancel(jid('A'));
  assert.equal(result.ok, true);
  assert.deepEqual(fake.cancelCalls, ['prompt-A']);
  assert.equal(fake.running[0][1], 'prompt-B');
  assert.equal((await svc.load(jid('B'))).status, 'running');
});

test('local queued cancel never calls provider and wakes next job', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  fake.externalBusy = true;
  await seedJob(svc, 'A', 'queued', null, '2026-01-01T00:00:00.000Z');
  await seedJob(svc, 'B', 'queued', null, '2026-01-01T00:00:01.000Z');
  await svc.startScheduler();
  const result = await svc.cancel(jid('A'));
  assert.equal(result.ok, true);
  assert.equal(result.cancel_method, 'local_unsubmitted');
  assert.deepEqual(fake.cancelCalls, []);
  fake.externalBusy = false;
  await until(() => fake.prompts.length === 1, 'next after local cancel');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('B'));
});

test('successful running cancel advances the next queued job', async t => {
  const { fake, service } = fixture(t);
  const svc = service();
  await seedJob(svc, 'A', 'running', 'prompt-A', '2026-01-01T00:00:00.000Z');
  await seedJob(svc, 'B', 'queued', null, '2026-01-01T00:00:01.000Z');
  fake.running.push([0, 'prompt-A', {}, {}]);
  await svc.startScheduler();
  assert.equal((await svc.cancel(jid('A'))).ok, true);
  await until(() => fake.prompts.length === 1, 'next after running cancel');
  assert.equal(fake.prompts[0].clientId, 'aigc-' + jid('B'));
});

import { acceptsOrigin } from './browser-origin.mjs';
test('gateway restricts browser origins for HTTP and WebSocket', () => {
  const host = '127.0.0.1:3308';
  assert.equal(acceptsOrigin({host}), true);
  assert.equal(acceptsOrigin({host, origin: 'http://' + host}), true);
  for (const origin of ['null', 'https://example.org', 'http://127.0.0.1:3310', '']) {
    assert.equal(acceptsOrigin({host, origin}), false);
  }
});
