export const HK = {
  heartRate: "HKQuantityTypeIdentifierHeartRate",
  restingHr: "HKQuantityTypeIdentifierRestingHeartRate",
  hrv: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  hrvRmssd: "HKQuantityTypeIdentifierHeartRateVariabilityRMSSD",
  steps: "HKQuantityTypeIdentifierStepCount",
  activeEnergy: "HKQuantityTypeIdentifierActiveEnergyBurned",
  weight: "HKQuantityTypeIdentifierBodyMass",
  dietaryEnergy: "HKQuantityTypeIdentifierDietaryEnergyConsumed",
  protein: "HKQuantityTypeIdentifierDietaryProtein",
  sleep: "HKCategoryTypeIdentifierSleepAnalysis",
  workout: "HKWorkoutTypeIdentifier",
} as const;

/** Types whose raw samples feed the daily summary. */
export const SUMMARY_SAMPLE_TYPES = new Set<string>([
  HK.restingHr,
  HK.hrv,
  HK.hrvRmssd,
  HK.weight,
  HK.sleep,
]);

export function sourceKey(row: { source_bundle_id?: string | null; source_name?: string | null }): string {
  return row.source_bundle_id || row.source_name || "unknown";
}

export function toKcal(value: number, unit: string | null): number {
  const u = (unit ?? "").toLowerCase();
  if (u === "kj") return value / 4.184;
  if (u === "j") return value / 4184;
  if (unit === "cal") return value / 1000;
  return value;
}

export function toKg(value: number, unit: string | null): number {
  const u = (unit ?? "").toLowerCase();
  if (u === "lb") return value * 0.45359237;
  if (u === "g") return value / 1000;
  if (u === "st") return value * 6.35029318;
  return value;
}

export function toGrams(value: number, unit: string | null): number {
  const u = (unit ?? "").toLowerCase();
  if (u === "mg") return value / 1000;
  if (u === "kg") return value * 1000;
  if (u === "oz") return value * 28.349523125;
  return value;
}

export function toMs(value: number, unit: string | null): number {
  return (unit ?? "").toLowerCase() === "s" ? value * 1000 : value;
}

export function toBpm(value: number, unit: string | null): number {
  return (unit ?? "").toLowerCase() === "count/s" ? value * 60 : value;
}
