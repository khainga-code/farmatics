/**
 * Individual goats and sheep.
 *
 * A batch still counts heads. These records sit beside that count so the farm
 * can follow one animal: its tag, its dam, its weighings, its treatments, its
 * breeding and how it left. Deaths, sales and transfers recorded here also
 * write the batch event, so the live count keeps one source of truth.
 *
 * Status is derived from the animal's own events, never stored, for the same
 * reason batch counts are derived: two phones must not disagree.
 */

import { z } from 'zod';
import {
  MORTALITY_CAUSE_CATEGORIES,
  addDays,
  dateOnlySchema,
  daysBetween,
  isoTimestampSchema,
  toDateOnly,
} from './poultry.js';

export const ANIMAL_SEXES = ['female', 'male'] as const;
export type AnimalSex = (typeof ANIMAL_SEXES)[number];

export const ANIMAL_SEX_LABELS: Record<AnimalSex, string> = {
  female: 'Female',
  male: 'Male',
};

export const ANIMAL_EVENT_KINDS = [
  'weight',
  'health',
  'mortality',
  'sale',
  'transfer',
  'mating',
  'pregnancy',
  'birth',
] as const;
export type AnimalEventKind = (typeof ANIMAL_EVENT_KINDS)[number];

export const ANIMAL_EVENT_LABELS: Record<AnimalEventKind, string> = {
  weight: 'Weighed',
  health: 'Health',
  mortality: 'Died',
  sale: 'Sold',
  transfer: 'Transferred',
  mating: 'Mating',
  pregnancy: 'Pregnancy check',
  birth: 'Birth',
};

export const PREGNANCY_RESULTS = ['confirmed', 'negative'] as const;
export type PregnancyResult = (typeof PREGNANCY_RESULTS)[number];

/** Species that may be tracked one animal at a time. */
export const TRACKED_SPECIES = ['goat', 'sheep'] as const;
export type TrackedSpecies = (typeof TRACKED_SPECIES)[number];

export function isTrackedSpecies(value: unknown): value is TrackedSpecies {
  return (TRACKED_SPECIES as readonly unknown[]).includes(value);
}

/** Goats carry about 150 days, sheep about 147. */
export const GESTATION_DAYS: Record<TrackedSpecies, number> = {
  goat: 150,
  sheep: 147,
};

// ---------------------------------------------------------------- schemas ---

const uuid = z.string().uuid('That is not a valid id.');
const trimmed = (min: number, max: number, message: string) =>
  z.string().trim().min(min, message).max(max, message);

export const animalInputSchema = z.object({
  batchId: uuid,
  tag: trimmed(1, 40, 'Give the animal a tag.'),
  name: trimmed(0, 60, 'Keep the name under 60 characters.').optional(),
  sex: z.enum(ANIMAL_SEXES),
  /** Unknown age is allowed; the birth date is not required. */
  birthDate: dateOnlySchema.optional(),
  damId: uuid.optional(),
  sireId: uuid.optional(),
  breed: trimmed(0, 60, 'Keep the breed under 60 characters.').optional(),
  notes: trimmed(0, 200, 'Keep the note under 200 characters.').optional(),
});

const eventBase = {
  animalId: uuid,
  recordedAt: isoTimestampSchema,
  clientTime: isoTimestampSchema.optional(),
  note: trimmed(0, 200, 'Keep the note under 200 characters.').optional(),
};

export const animalEventInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('weight'),
    ...eventBase,
    weightKg: z
      .number()
      .positive('Enter a weight.')
      .max(2000, 'That weight is too high for one animal.'),
  }),
  z.object({
    kind: z.literal('health'),
    ...eventBase,
    note: trimmed(3, 200, 'Say what was done.'),
  }),
  z.object({
    kind: z.literal('mortality'),
    ...eventBase,
    cause: trimmed(0, 120, 'Keep the cause under 120 characters.').optional(),
    causeCategory: z.enum(MORTALITY_CAUSE_CATEGORIES).optional(),
  }),
  z.object({
    kind: z.literal('sale'),
    ...eventBase,
    buyer: trimmed(0, 120, 'Keep the buyer name under 120 characters.').optional(),
    unitPriceKes: z.number().min(0).max(1_000_000).optional(),
  }),
  z.object({
    kind: z.literal('transfer'),
    ...eventBase,
    toBatchId: uuid,
  }),
  z.object({
    kind: z.literal('mating'),
    ...eventBase,
    /** A registered ram or buck; leave empty for an outside sire. */
    partnerId: uuid.optional(),
  }),
  z.object({
    kind: z.literal('pregnancy'),
    ...eventBase,
    result: z.enum(PREGNANCY_RESULTS),
  }),
  z.object({
    kind: z.literal('birth'),
    ...eventBase,
    offspringCount: z.number().int().min(1).max(20),
  }),
]);

export type AnimalInput = z.infer<typeof animalInputSchema>;
export type AnimalEventInput = z.infer<typeof animalEventInputSchema>;

// ----------------------------------------------------------------- status ---

export type AnimalLifecycleStatus = 'alive' | 'dead' | 'sold' | 'transferred';

const LIFECYCLE_KINDS: ReadonlyArray<AnimalEventKind> = ['mortality', 'sale', 'transfer'];

export interface AnimalStatusEvent {
  kind: AnimalEventKind;
  recordedAt: string;
  toBatchId?: string | null;
}

export interface AnimalStatus {
  status: AnimalLifecycleStatus;
  /** Where a transferred animal went. */
  toBatchId: string | null;
  since: string | null;
}

/** The latest death, sale or transfer wins; no such event means alive. */
export function animalStatus(events: ReadonlyArray<AnimalStatusEvent>): AnimalStatus {
  const lifecycle = events
    .filter((event) => LIFECYCLE_KINDS.includes(event.kind))
    .slice()
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
  const latest = lifecycle[0];
  if (!latest) return { status: 'alive', toBatchId: null, since: null };
  return {
    status:
      latest.kind === 'mortality' ? 'dead' : latest.kind === 'sale' ? 'sold' : 'transferred',
    toBatchId: latest.toBatchId ?? null,
    since: latest.recordedAt,
  };
}

/** The batch the animal is in now, following the latest transfer. */
export function currentBatchId(
  batchId: string,
  events: ReadonlyArray<AnimalStatusEvent>,
): string {
  const status = animalStatus(events);
  return status.status === 'transferred' && status.toBatchId ? status.toBatchId : batchId;
}

// --------------------------------------------------------------- breeding ---

export interface BreedingEvent {
  kind: AnimalEventKind;
  recordedAt: string;
  result?: string | null;
}

export interface PregnancyReading {
  bredOn: string;
  dueOn: string;
  /** Negative when the due date has passed. */
  daysToGo: number;
  confirmed: boolean;
}

/**
 * The current pregnancy, if the animal is probably still carrying.
 *
 * A birth or a negative check ends it. A mating alone is a guess until a check
 * confirms it, so `confirmed` says which one this is. A mating more than two
 * weeks past its due date is treated as missed and returns null.
 */
export function currentPregnancy(
  species: TrackedSpecies,
  events: ReadonlyArray<BreedingEvent>,
  onDate: string | Date = new Date(),
): PregnancyReading | null {
  const sorted = events
    .filter((event) => ['mating', 'pregnancy', 'birth'].includes(event.kind))
    .slice()
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
  const latest = sorted[0];
  if (!latest || latest.kind === 'birth') return null;
  if (latest.kind === 'pregnancy' && latest.result === 'negative') return null;

  const mating = sorted.find((event) => event.kind === 'mating');
  const bredOn = toDateOnly(mating?.recordedAt ?? latest.recordedAt);
  const dueOn = addDays(bredOn, GESTATION_DAYS[species]);
  const today = toDateOnly(onDate);
  if (today > addDays(dueOn, 14)) return null;

  return {
    bredOn,
    dueOn,
    daysToGo: daysBetween(today, dueOn),
    confirmed: latest.kind === 'pregnancy' && latest.result === 'confirmed',
  };
}
