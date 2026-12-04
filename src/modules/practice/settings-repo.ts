import { eq, sql, type AnyColumn } from "drizzle-orm";
import { db } from "@/db/client";
import { practiceSettings } from "@/db/schema";
import { stampIfAnyChanged } from "@/modules/shared/edit-stamp";

export interface PracticeSettings {
  setsPerStrike: number;
  strikesPerLoadedLocation: number;
  locationsToSolidify: number;
  vocabIntervalL1Days: number;
  vocabIntervalL2Days: number;
  vocabLapseIntervalDays: number;
  vocabLevelToMemorize: number;
  updatedAt: Date;
  updatedBy: string | null;
}

const DEFAULT: PracticeSettings = {
  setsPerStrike: 5,
  strikesPerLoadedLocation: 5,
  locationsToSolidify: 7,
  vocabIntervalL1Days: 1,
  vocabIntervalL2Days: 3,
  vocabLapseIntervalDays: 1,
  vocabLevelToMemorize: 3,
  updatedAt: new Date(0),
  updatedBy: null,
};

/**
 * Singleton row at id=1. If somehow missing (shouldn't happen — migration
 * 0011 seeds it), return safe defaults so the app stays up.
 */
export async function getSettings(): Promise<PracticeSettings> {
  const [row] = await db
    .select({
      setsPerStrike: practiceSettings.setsPerStrike,
      strikesPerLoadedLocation: practiceSettings.strikesPerLoadedLocation,
      locationsToSolidify: practiceSettings.locationsToSolidify,
      vocabIntervalL1Days: practiceSettings.vocabIntervalL1Days,
      vocabIntervalL2Days: practiceSettings.vocabIntervalL2Days,
      vocabLapseIntervalDays: practiceSettings.vocabLapseIntervalDays,
      vocabLevelToMemorize: practiceSettings.vocabLevelToMemorize,
      updatedAt: practiceSettings.updatedAt,
      updatedBy: practiceSettings.updatedBy,
    })
    .from(practiceSettings)
    .where(eq(practiceSettings.id, 1))
    .limit(1);
  return row ?? DEFAULT;
}

export interface SettingsPatch {
  setsPerStrike?: number;
  strikesPerLoadedLocation?: number;
  locationsToSolidify?: number;
  vocabIntervalL1Days?: number;
  vocabIntervalL2Days?: number;
  vocabLapseIntervalDays?: number;
  vocabLevelToMemorize?: number;
}

const SETTINGS_KEYS = [
  "setsPerStrike",
  "strikesPerLoadedLocation",
  "locationsToSolidify",
  "vocabIntervalL1Days",
  "vocabIntervalL2Days",
  "vocabLapseIntervalDays",
  "vocabLevelToMemorize",
] as const satisfies readonly (keyof SettingsPatch)[];

export async function updateSettings(
  updatedBy: string,
  patch: SettingsPatch,
): Promise<PracticeSettings> {
  // SHAN-762: /settings/practice saves every field, so a Save that changes
  // nothing must keep "Last updated ... by ...". Both stamps move only when a
  // patched column differs from the stored one, decided inside the UPDATE.
  const set: Record<string, unknown> = {};
  const changes: [AnyColumn, unknown][] = [];
  for (const key of SETTINGS_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    set[key] = value;
    changes.push([practiceSettings[key], value]);
  }
  if (changes.length === 0) return getSettings();
  set.updatedAt = stampIfAnyChanged(changes, practiceSettings.updatedAt);
  set.updatedBy = stampIfAnyChanged(changes, practiceSettings.updatedBy, sql`${updatedBy}::uuid`);

  const [row] = await db
    .update(practiceSettings)
    .set(set)
    .where(eq(practiceSettings.id, 1))
    .returning({
      setsPerStrike: practiceSettings.setsPerStrike,
      strikesPerLoadedLocation: practiceSettings.strikesPerLoadedLocation,
      locationsToSolidify: practiceSettings.locationsToSolidify,
      vocabIntervalL1Days: practiceSettings.vocabIntervalL1Days,
      vocabIntervalL2Days: practiceSettings.vocabIntervalL2Days,
      vocabLapseIntervalDays: practiceSettings.vocabLapseIntervalDays,
      vocabLevelToMemorize: practiceSettings.vocabLevelToMemorize,
      updatedAt: practiceSettings.updatedAt,
      updatedBy: practiceSettings.updatedBy,
    });
  return row;
}
