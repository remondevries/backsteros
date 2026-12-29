export const HK = {
  heartRate: "HKQuantityTypeIdentifierHeartRate",
  restingHr: "HKQuantityTypeIdentifierRestingHeartRate",
  hrv: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
  hrvRmssd: "HKQuantityTypeIdentifierHeartRateVariabilityRMSSD",
  steps: "HKQuantityTypeIdentifierStepCount",
  activeEnergy: "HKQuantityTypeIdentifierActiveEnergyBurned",
  basalEnergy: "HKQuantityTypeIdentifierBasalEnergyBurned",
  walkingRunningDistance: "HKQuantityTypeIdentifierDistanceWalkingRunning",
  exerciseTime: "HKQuantityTypeIdentifierAppleExerciseTime",
  weight: "HKQuantityTypeIdentifierBodyMass",
  dietaryEnergy: "HKQuantityTypeIdentifierDietaryEnergyConsumed",
  protein: "HKQuantityTypeIdentifierDietaryProtein",
  flights: "HKQuantityTypeIdentifierFlightsClimbed",
  standTime: "HKQuantityTypeIdentifierAppleStandTime",
  daylight: "HKQuantityTypeIdentifierTimeInDaylight",
  walkingSpeed: "HKQuantityTypeIdentifierWalkingSpeed",
  walkingHr: "HKQuantityTypeIdentifierWalkingHeartRateAverage",
  respiratoryRate: "HKQuantityTypeIdentifierRespiratoryRate",
  oxygenSaturation: "HKQuantityTypeIdentifierOxygenSaturation",
  vo2Max: "HKQuantityTypeIdentifierVO2Max",
  bodyFat: "HKQuantityTypeIdentifierBodyFatPercentage",
  leanMass: "HKQuantityTypeIdentifierLeanBodyMass",
  carbs: "HKQuantityTypeIdentifierDietaryCarbohydrates",
  fat: "HKQuantityTypeIdentifierDietaryFatTotal",
  fiber: "HKQuantityTypeIdentifierDietaryFiber",
  sugar: "HKQuantityTypeIdentifierDietarySugar",
  sodium: "HKQuantityTypeIdentifierDietarySodium",
  water: "HKQuantityTypeIdentifierDietaryWater",
  caffeine: "HKQuantityTypeIdentifierDietaryCaffeine",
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

export function toMeters(value: number, unit: string | null): number {
  const u = (unit ?? "").toLowerCase();
  if (u === "km") return value * 1000;
  if (u === "mi") return value * 1609.344;
  if (u === "cm") return value / 100;
  if (u === "ft") return value * 0.3048;
  if (u === "yd") return value * 0.9144;
  return value;
}

export function toMinutes(value: number, unit: string | null): number {
  const u = (unit ?? "").toLowerCase();
  if (u === "s") return value / 60;
  if (u === "hr" || u === "h") return value * 60;
  return value;
}

/** HealthKit stores percentages as a fraction (0.97 = 97%). */
export function toPercent(value: number): number {
  return value <= 1 ? value * 100 : value;
}

export function toMl(value: number, unit: string | null): number {
  const u = (unit ?? "").toLowerCase();
  if (u === "l") return value * 1000;
  if (u.startsWith("fl_oz")) return value * 29.5735295625;
  return value;
}

export function toBpm(value: number, unit: string | null): number {
  return (unit ?? "").toLowerCase() === "count/s" ? value * 60 : value;
}
