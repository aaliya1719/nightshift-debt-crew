import fs from 'node:fs';
import { StateManager } from './state.js';

export interface SchedulerOptions {
  shiftDurationHours: number;
  waveIntervalMinutes: number;
  killSwitchFile: string;
  dailyBudgetUsd: number;
  maxWaves?: number;
  stateFilePath?: string;
  runsDir?: string;
  runWave: (waveNumber: number) => Promise<void>;
  onShiftComplete?: () => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface SchedulerResult {
  wavesCompleted: number;
  stoppedReason: 'duration_reached' | 'kill_switch' | 'budget_cap' | 'max_waves';
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeBackoffMs(consecutiveFailures: number, baseMs = 60_000, maxMs = 15 * 60_000): number {
  const factor = Math.pow(2, Math.max(0, consecutiveFailures - 1));
  return Math.min(baseMs * factor, maxMs);
}

export async function runNightshiftShift(opts: SchedulerOptions): Promise<SchedulerResult> {
  const state = new StateManager({
    stateFilePath: opts.stateFilePath,
    runsDir: opts.runsDir,
  });
  const sleep = opts.sleepFn ?? defaultSleep;
  const endTimeMs = Date.now() + opts.shiftDurationHours * 60 * 60 * 1000;
  const intervalMs = opts.waveIntervalMinutes * 60 * 1000;

  let waveNumber = 0;
  let consecutiveFailures = 0;
  let stoppedReason: SchedulerResult['stoppedReason'] = 'duration_reached';

  state.addLogEntry({
    agent: 'system',
    step: `Nightshift shift started: target ${opts.shiftDurationHours}h, wave interval ${opts.waveIntervalMinutes}m.`,
    status: 'info',
  });

  while (Date.now() < endTimeMs) {
    if (fs.existsSync(opts.killSwitchFile)) {
      stoppedReason = 'kill_switch';
      state.addLogEntry({
        agent: 'system',
        step: 'Kill switch detected before wave; ending shift.',
        status: 'warn',
      });
      break;
    }

    if (state.getTotalCostUsd() >= opts.dailyBudgetUsd) {
      stoppedReason = 'budget_cap';
      state.addLogEntry({
        agent: 'system',
        step: 'Daily budget cap reached before wave; ending shift.',
        status: 'warn',
      });
      break;
    }

    if (opts.maxWaves !== undefined && waveNumber >= opts.maxWaves) {
      stoppedReason = 'max_waves';
      break;
    }

    waveNumber += 1;
    state.addLogEntry({
      agent: 'system',
      step: `Starting wave ${waveNumber}.`,
      status: 'info',
    });

    try {
      await opts.runWave(waveNumber);
      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      const backoffMs = computeBackoffMs(consecutiveFailures);
      state.addLogEntry({
        agent: 'system',
        step: `Wave ${waveNumber} failed (${msg}); backing off for ${Math.round(backoffMs / 1000)}s.`,
        status: 'error',
      });
      await sleep(backoffMs);
      continue;
    }

    if (Date.now() >= endTimeMs || (opts.maxWaves !== undefined && waveNumber >= opts.maxWaves)) {
      stoppedReason = opts.maxWaves !== undefined && waveNumber >= opts.maxWaves ? 'max_waves' : 'duration_reached';
      break;
    }

    const remainingMs = endTimeMs - Date.now();
    const waitMs = Math.min(intervalMs, Math.max(0, remainingMs));
    state.addLogEntry({
      agent: 'system',
      step: `Wave ${waveNumber} finished; sleeping ${Math.round(waitMs / 60_000)}m until next wave.`,
      status: 'info',
    });
    await sleep(waitMs);
  }

  state.addLogEntry({
    agent: 'system',
    step: `Nightshift shift ended after ${waveNumber} wave(s) (reason: ${stoppedReason}).`,
    status: 'info',
  });

  if (opts.onShiftComplete) {
    await opts.onShiftComplete();
  }

  return { wavesCompleted: waveNumber, stoppedReason };
}
