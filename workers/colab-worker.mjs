/**
 * CutRig — Optional Google Colab GPU Worker (Node 22, zero npm dependencies)
 *
 * Wraps the `colab` CLI (`google-colab-cli`) as a reusable, ephemeral NVIDIA GPU worker:
 *   1. Isolates session state via `--config <tmp>/sessions.json` (never touches user sessions)
 *   2. Provisions a fresh GPU VM (`T4`, `L4`, `G4`, `A100`, `H100`, or `CPU`)
 *   3. Uploads minimal local payload (e.g. extracted audio, trimmed 5–15s segment, sampled JPGs)
 *   4. Executes a remote Python job script from `workers/colab/` with live JSON progress streaming
 *   5. Downloads output artifacts back to the local CutRig workspace
 *   6. ALWAYS runs `colab stop` in a `finally` block so no VM is ever left burning compute units
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const ALLOWED_COLAB_GPUS = new Set(['T4', 'L4', 'G4', 'A100', 'H100', 'CPU']);

export function findColabBin() {
  const explicit = (process.env.CUTRIG_COLAB_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'colab'),
    '/opt/homebrew/bin/colab',
    '/usr/local/bin/colab',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, 'colab');
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export function getColabAuthMode() {
  const mode = (process.env.CUTRIG_COLAB_AUTH || 'oauth2').trim().toLowerCase();
  return mode === 'adc' ? 'adc' : 'oauth2';
}

export function getColabInfo() {
  const bin = findColabBin();
  return {
    installed: Boolean(bin),
    bin: bin || null,
    authMode: getColabAuthMode(),
  };
}

function buildColabBaseArgs(configPath, authMode) {
  const args = [];
  if (configPath) args.push('--config', configPath);
  if (authMode === 'adc') args.push('--auth', 'adc');
  return args;
}

function formatColabError(rawOutput, fallback) {
  const text = String(rawOutput || '').trim();
  if (/To authorize colab-cli|Enter the authorization code/i.test(text)) {
    return "Colab CLI is not signed in yet. Run 'colab sessions' once in your terminal to complete Google sign-in, then retry.";
  }
  if (/ColabRequestError[^\n]*(?:Unauthorized|401|403)|invalid_grant|Reauthentication/i.test(text)) {
    return "Colab CLI authentication expired or lacks scope. Run 'colab sessions' (or 'colab logout && colab sessions') in your terminal to re-authenticate.";
  }
  if (/No quota|entitlement|400.*assignment|Allocation refused/i.test(text)) {
    return text.slice(-400);
  }
  return text.slice(-600) || fallback;
}

function execColabCmd(bin, args, { timeoutMs = 120000, onStdoutLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        PATH: `${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
      },
    });

    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let timedOut = false;

    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000);
    }, timeoutMs) : null;

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stdout += str;
      if (/To authorize colab-cli|Enter the authorization code/i.test(stdout)) {
        child.kill('SIGTERM');
      }
      if (onStdoutLine) {
        lineBuf += str;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        for (const line of lines) onStdoutLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stderr += str;
      if (/To authorize colab-cli|Enter the authorization code/i.test(stderr)) {
        child.kill('SIGTERM');
      }
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (onStdoutLine && lineBuf.trim()) onStdoutLine(lineBuf);
      const combined = `${stdout}\n${stderr}`.trim();
      if (timedOut) {
        return reject(new Error(formatColabError(combined, `Colab CLI timed out after ${Math.round(timeoutMs / 1000)}s`)));
      }
      if (code !== 0) {
        return reject(new Error(formatColabError(combined, `colab exited with code ${code}`)));
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Read-only check verifying whether `colab` CLI is installed and signed in.
 * Never allocates a VM or spends compute units.
 */
export async function checkColabAuth() {
  const info = getColabInfo();
  if (!info.installed) {
    return {
      installed: false,
      authenticated: false,
      authMode: info.authMode,
      message: "Colab CLI not installed. Install optionally with: uv tool install google-colab-cli",
    };
  }
  try {
    const { stdout, stderr } = await execColabCmd(
      info.bin,
      [...buildColabBaseArgs(null, info.authMode), 'sessions'],
      { timeoutMs: 15000 },
    );
    return {
      installed: true,
      authenticated: true,
      authMode: info.authMode,
      message: 'Colab CLI authenticated and ready (on-demand GPU burst available).',
      detail: (stdout || stderr).trim().slice(0, 240),
    };
  } catch (err) {
    return {
      installed: true,
      authenticated: false,
      authMode: info.authMode,
      message: err.message,
    };
  }
}

/**
 * Reusable ephemeral Colab GPU job runner.
 * Guarantees `colab stop -s <session>` in `finally` so no GPU VM is ever leaked.
 */
export async function runColabJob({
  gpu = 'T4',
  authMode = getColabAuthMode(),
  scriptPath,
  uploads = [],
  downloads = [],
  env = {},
  timeoutSec = 600,
  onProgress,
}) {
  const bin = findColabBin();
  if (!bin) {
    throw new Error("Colab CLI ('colab') is not installed. Install with 'uv tool install google-colab-cli' or use Local CPU.");
  }
  const normalizedGpu = String(gpu || 'T4').toUpperCase();
  if (!ALLOWED_COLAB_GPUS.has(normalizedGpu)) {
    throw new Error(`Unsupported Colab GPU "${gpu}". Supported: ${[...ALLOWED_COLAB_GPUS].join(', ')}`);
  }
  if (!scriptPath || !fs.existsSync(scriptPath)) {
    throw new Error(`Colab worker script not found: ${scriptPath}`);
  }

  const runId = crypto.randomBytes(4).toString('hex');
  const sessionName = `cutrig_${runId}`;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cutrig_colab_'));
  const cfgPath = path.join(tmpDir, 'sessions.json');
  const baseArgs = buildColabBaseArgs(cfgPath, authMode);
  let sessionAttempted = false;

  const emit = (stage, progress) => {
    if (typeof onProgress === 'function') {
      try { onProgress({ stage, progress }); } catch {}
    }
  };

  try {
    // 1. Provision fresh VM (mark sessionAttempted before spawning so timeouts still tear down)
    emit(`colab_provisioning_${normalizedGpu.toLowerCase()}`, 0.14);
    const newArgs = [...baseArgs, 'new', '-s', sessionName];
    if (normalizedGpu !== 'CPU') newArgs.push('--gpu', normalizedGpu);
    sessionAttempted = true;
    await execColabCmd(bin, newArgs, { timeoutMs: 120000 });

    // 2. Upload minimal local payloads (e.g., extracted audio / trimmed segment)
    if (uploads.length > 0) {
      emit('colab_uploading_payload', 0.22);
      for (const [localPath, remotePath] of uploads) {
        await execColabCmd(
          bin,
          [...baseArgs, 'upload', '-s', sessionName, localPath, remotePath],
          { timeoutMs: 120000 },
        );
      }
    }

    // 3. Execute remote worker script with live JSON progress parsing
    emit(`colab_running_${normalizedGpu.toLowerCase()}`, 0.30);
    const execArgs = [
      ...baseArgs,
      'exec',
      '-s', sessionName,
      '-f', scriptPath,
      '--timeout', String(Math.max(60, Number(timeoutSec) || 600)),
    ];
    for (const [k, v] of Object.entries(env || {})) {
      execArgs.push('--env', `${k}=${String(v)}`);
    }

    const execResult = await execColabCmd(bin, execArgs, {
      timeoutMs: (Math.max(120, Number(timeoutSec) || 600) + 60) * 1000,
      onStdoutLine: (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const evt = JSON.parse(trimmed);
          if (evt.stage) emit(evt.stage, typeof evt.progress === 'number' ? evt.progress : undefined);
        } catch {
          // ignore non-JSON output
        }
      },
    });

    // 4. Download outputs back to local workspace
    if (downloads.length > 0) {
      emit('colab_downloading_output', 0.90);
      for (const [remotePath, localPath] of downloads) {
        await fsp.mkdir(path.dirname(localPath), { recursive: true });
        await execColabCmd(
          bin,
          [...baseArgs, 'download', '-s', sessionName, remotePath, localPath],
          { timeoutMs: 120000 },
        );
      }
    }

    return { ok: true, sessionName, gpu: normalizedGpu, stdout: execResult.stdout };
  } finally {
    // 5. GUARANTEED VM shutdown so CutRig never leaks Colab compute units
    if (sessionAttempted) {
      emit('colab_releasing_gpu', 0.96);
      try {
        await execColabCmd(bin, [...baseArgs, 'stop', '-s', sessionName], { timeoutMs: 30000 });
      } catch (stopErr) {
        console.warn(`[CutRig Colab] Warning: stop failed for ${sessionName}: ${stopErr.message}`);
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
