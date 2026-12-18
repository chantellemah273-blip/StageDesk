const gpuBusy = () => ({ acquired: false, reason: 'GPU_BUSY' });

export function isManagedLocalLlm(baseUrl) {
  try {
    const { hostname, port } = new URL(baseUrl);
    return port === '8316' && ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

export class GpuLeaseManager {
  constructor({
    stopLlm = async () => {}, startLlm = async () => {}, detectLlmRunning = async () => false,
    freeComfy = async () => {}, isGpuBusy = async () => false, llmIdleMs = 0, enabled = true
  } = {}) {
    Object.assign(this, { stopLlm, startLlm, detectLlmRunning, freeComfy, isGpuBusy, llmIdleMs, enabled });
    this.owner = 'idle';
    this.switchLock = Promise.resolve();
    this.llmUsers = 0;
    this.llmDrain = Promise.resolve();
    this.resolveLlmDrain = null;
    this.sleepTimer = null;
    this.stopped = false;
  }

  serialize(operation) {
    const next = this.switchLock.then(operation);
    this.switchLock = next.catch(() => {});
    return next;
  }

  async giveGpuTo(owner, { freeComfy, signal }) {
    if (!this.enabled) return;
    return this.serialize(async () => {
      signal?.throwIfAborted();
      if (this.owner === 'tts') throw new Error('GPU_BUSY');
      await this.llmDrain;
      signal?.throwIfAborted();
      this.clearSleepTimer();
      try {
        if (this.owner === 'llm' || await this.detectLlmRunning()) {
          await this.stopLlm();
          this.owner = 'idle';
        }
        if (freeComfy) await this.freeComfyBestEffort(signal);
        signal?.throwIfAborted();
        this.owner = owner;
      } finally {
        this.scheduleLlmSleep();
      }
    });
  }

  async freeComfyBestEffort(signal) {
    try { await this.freeComfy(signal); } catch { /* Comfy may be unavailable during a handoff. */ }
  }

  acquireForComfy({ freeComfy = false } = {}) {
    return this.giveGpuTo('comfy', { freeComfy });
  }

  acquireForTts({ signal } = {}) {
    return this.giveGpuTo('tts', { freeComfy: true, signal });
  }

  async localLlmBusy(check) {
    if (this.stopped || this.owner === 'tts') return true;
    try { return await check() || this.stopped; }
    catch { return true; } // An unavailable queue cannot establish that the GPU is idle.
  }

  async acquireForLocalLlm({ isGpuBusy = this.isGpuBusy, timeoutMs } = {}) {
    if (this.stopped) return gpuBusy();
    if (!this.enabled) return { acquired: true };
    if (await this.localLlmBusy(isGpuBusy)) return gpuBusy();
    return this.serialize(async () => {
      if (await this.localLlmBusy(isGpuBusy)) return gpuBusy();
      this.clearSleepTimer();
      try {
        if (!this.llmUsers) {
          if (this.owner !== 'llm') await this.freeComfyBestEffort();
          if (await this.localLlmBusy(isGpuBusy)) return gpuBusy();
          const result = await this.startLlm({ timeoutMs });
          this.owner = 'llm';
          this.served = result?.served;
          this.llmDrain = new Promise(resolve => { this.resolveLlmDrain = resolve; });
        }
        this.llmUsers += 1;
        return { acquired: true, served: this.served };
      } finally {
        this.scheduleLlmSleep();
      }
    });
  }

  async switchLocalProfile(switchProfile) {
    if (this.stopped) return gpuBusy();
    if (!this.enabled) return switchProfile();
    if (await this.localLlmBusy(this.isGpuBusy)) return gpuBusy();
    return this.serialize(async () => {
      if (this.llmUsers || await this.localLlmBusy(this.isGpuBusy)) return gpuBusy();
      this.clearSleepTimer();
      try {
        if (this.owner !== 'llm') await this.freeComfyBestEffort();
        if (await this.localLlmBusy(this.isGpuBusy)) return gpuBusy();
        const result = await switchProfile();
        this.owner = 'llm';
        this.served = result?.served;
        return result;
      } finally {
        this.scheduleLlmSleep();
      }
    });
  }

  release(owner) {
    if (this.owner === owner && owner === 'tts') this.owner = 'idle';
  }

  touchLlm() {
    if (this.llmUsers > 0 && --this.llmUsers === 0) {
      this.resolveLlmDrain();
      this.resolveLlmDrain = null;
    }
    this.scheduleLlmSleep();
  }

  clearSleepTimer() {
    clearTimeout(this.sleepTimer);
    this.sleepTimer = null;
  }

  scheduleLlmSleep(delayMs = this.llmIdleMs) {
    if (this.stopped || this.owner !== 'llm' || this.llmUsers) return;
    this.clearSleepTimer();
    const timer = setTimeout(() => {
      void this.serialize(async () => {
        if (this.sleepTimer !== timer || this.llmUsers || this.owner !== 'llm') return;
        this.sleepTimer = null;
        try {
          await this.stopLlm();
          this.owner = 'idle';
        } catch (error) {
          console.error('[LLM_IDLE_STOP_FAILED]', error.code || 'FAILED');
          this.scheduleLlmSleep(Math.max(this.llmIdleMs, 1000));
        }
      });
    }, delayMs);
    this.sleepTimer = timer;
    timer.unref();
  }

  status() {
    return { owner: this.owner, llm_idle_ms: this.llmIdleMs, llm_sleep_scheduled: this.sleepTimer !== null };
  }

  async reconcileStartup() {
    if (!this.enabled || this.stopped) return;
    await this.serialize(async () => {
      if (this.stopped || this.owner !== 'idle' || this.llmUsers) return;
      if (await this.detectLlmRunning()) await this.stopLlm();
    });
  }

  async shutdown() {
    this.stop();
    if (!this.enabled) return;
    await this.serialize(async () => {
      if (this.owner !== 'llm') return;
      await this.llmDrain;
      await this.stopLlm();
      this.owner = 'idle';
    });
  }

  stop() {
    this.stopped = true;
    this.clearSleepTimer();
  }
}
