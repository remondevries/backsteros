import { addDays } from "./time.js";

/**
 * Recovery score (DOC-2229, confirmed by Dennis on 29 Dec 2026).
 * Bump SCORE_VERSION whenever any constant or rule here changes.
 */
export const RECOVERY = {
  SCORE_VERSION: "recovery-v1",
  HRV_WEIGHT: 0.7,
  RHR_WEIGHT: 0.3,
  BASELINE_DAYS: 30,
  MIN_BASELINE_DAYS: 7,
  /** Score for a normal day (combined z = 0). */
  CENTER: 50,
  /** Points per unit of combined z. */
  POINTS_PER_Z: 15,
  MIN_SCORE: 0,
  MAX_SCORE: 100,
  /** Floors on the baseline SD so a flat baseline cannot explode the z-score. */
  MIN_LN_HRV_SD: 0.05,
  MIN_RHR_SD: 1,
  /** Readings up to this long after waking still count as overnight. */
  AFTER_WAKING_MINUTES: 60,
} as const;

export type RecoveryInput = {
  day: string;
  hrv: number | null;
  rhr: number | null;
  /** Source and method key; a change restarts the baseline. */
  source: string | null;
};

export type RecoveryResult = {
  score: number | null;
  baselineDays: number;
  hrvBaseline: number | null;
  rhrBaseline: number | null;
};

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function sd(xs: number[], m: number): number {
  if (xs.length < 2) return 0;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

function usable(x: RecoveryInput | undefined): x is RecoveryInput & { hrv: number; rhr: number; source: string } {
  return Boolean(x && x.hrv != null && x.hrv > 0 && x.rhr != null && x.rhr > 0 && x.source);
}

export function mapZToScore(z: number): number {
  const raw = RECOVERY.CENTER + RECOVERY.POINTS_PER_Z * z;
  return Math.round(Math.min(RECOVERY.MAX_SCORE, Math.max(RECOVERY.MIN_SCORE, raw)) * 10) / 10;
}

export function computeRecovery(day: string, byDay: Map<string, RecoveryInput>): RecoveryResult {
  const today = byDay.get(day);
  if (!usable(today)) return { score: null, baselineDays: 0, hrvBaseline: null, rhrBaseline: null };
  const lnHrv: number[] = [];
  const rhr: number[] = [];
  for (let i = 1; i <= RECOVERY.BASELINE_DAYS; i++) {
    const prev = byDay.get(addDays(day, -i));
    if (!prev || !prev.source) continue;
    // A different source ends this baseline: the warm-up restarts after a switch.
    if (prev.source !== today.source) break;
    if (!usable(prev)) continue;
    lnHrv.push(Math.log(prev.hrv));
    rhr.push(prev.rhr);
  }
  const n = lnHrv.length;
  if (n === 0) return { score: null, baselineDays: 0, hrvBaseline: null, rhrBaseline: null };
  const mH = mean(lnHrv);
  const mR = mean(rhr);
  const base = { baselineDays: n, hrvBaseline: Math.exp(mH), rhrBaseline: mR };
  if (n < RECOVERY.MIN_BASELINE_DAYS) return { score: null, ...base };
  const zH = (Math.log(today.hrv) - mH) / Math.max(sd(lnHrv, mH), RECOVERY.MIN_LN_HRV_SD);
  const zR = (today.rhr - mR) / Math.max(sd(rhr, mR), RECOVERY.MIN_RHR_SD);
  const z = RECOVERY.HRV_WEIGHT * zH + RECOVERY.RHR_WEIGHT * -zR;
  return { score: mapZToScore(z), ...base };
}
