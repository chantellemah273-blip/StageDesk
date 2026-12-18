import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG_BIN, ROOT } from './runtime.mjs';
import { QWEN_TTS_PYTHON } from './models/registry.mjs';

export const LOCAL_MEDIA_TIMEOUT = 180_000;
export const isLocalMediaJob = type => type === 'generate_speech' || type === 'mux_video_audio';

// Wait for close even on abort so the queue slot outlives the worker process.
function runProcess(command, args, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let error;
    let stopping = false;
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-65536); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    const stop = () => {
      if (stopping || !child.pid) return;
      stopping = true;
      if (process.platform !== 'win32') {
        child.kill('SIGKILL');
        return;
      }
      // The Windows venv executable can launch a second Python process.
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => child.kill());
      killer.once('exit', status => { if (status !== 0) child.kill(); });
    };
    const timer = setTimeout(() => {
      error = new Error('LOCAL_MEDIA_TIMEOUT');
      stop();
    }, LOCAL_MEDIA_TIMEOUT);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', cause => { error ??= cause; });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(error);
      else if (code !== 0) reject(new Error(stderr.trim().slice(-1500) || `LOCAL_MEDIA_EXIT_${code}`));
      else resolve(stdout);
    });
  });
}

export async function runQwenSpeech(request, { signal }) {
  const requestPath = path.join(path.dirname(request.output_path), 'request.json');
  try {
    await fs.writeFile(requestPath, JSON.stringify(request), 'utf8');
    const stdout = await runProcess(QWEN_TTS_PYTHON, [
      path.join(ROOT, 'scripts', 'qwen_tts_worker.py'), '--request', requestPath
    ], signal);
    const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    if (result.ok !== true || result.output_path !== request.output_path || result.sample_rate !== 24000 ||
      !Number.isFinite(result.duration_sec) || result.duration_sec <= 0) throw new Error('INVALID_SPEECH_OUTPUT');
    return result;
  } finally { await fs.rm(requestPath, { force: true }); }
}

export function runVideoMux({ videoPath, audioPath, ambiencePath, sourceHasAudio, ambienceVolumeDb, duration, outputPath }, { signal }) {
  if (!(Number.isFinite(duration) && duration > 0)) throw new Error('INVALID_VIDEO_DURATION');
  const ambienceStream = ambiencePath ? '2:a:0' : sourceHasAudio ? '0:a:0' : null;
  // A finite pad avoids an endless audio filter when stream-copy ends first.
  const fit = `apad=whole_dur=${duration},atrim=duration=${duration}[a]`;
  const filter = ambienceStream
    ? `[${ambienceStream}]volume=${ambienceVolumeDb}dB[amb];[1:a:0][amb]amix=inputs=2:duration=longest:normalize=0,${fit}`
    : `[1:a:0]${fit}`;
  return runProcess(FFMPEG_BIN, [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-i', videoPath, '-i', audioPath,
    ...(ambiencePath ? ['-i', ambiencePath] : []), '-filter_complex', filter,
    '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', outputPath
  ], signal);
}
