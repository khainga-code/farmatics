import { describe, expect, it } from 'vitest';
import {
  animalEventInputSchema,
  animalInputSchema,
  animalStatus,
  currentBatchId,
  currentPregnancy,
  GESTATION_DAYS,
} from '../src/animals.js';

const batchId = '11111111-1111-4111-8111-111111111111';
const animalId = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const at = '2026-05-01T08:00:00.000Z';

describe('animal records', () => {
  it('needs a tag, a sex and a batch', () => {
    expect(animalInputSchema.safeParse({ batchId, tag: 'G-014', sex: 'female' }).success).toBe(true);
    expect(animalInputSchema.safeParse({ batchId, tag: '  ', sex: 'female' }).success).toBe(false);
    expect(animalInputSchema.safeParse({ batchId, tag: 'G-014', sex: 'doe' }).success).toBe(false);
    expect(animalInputSchema.safeParse({ tag: 'G-014', sex: 'female' }).success).toBe(false);
  });

  it('lets a birth date, dam and sire stay empty', () => {
    const parsed = animalInputSchema.safeParse({ batchId, tag: 'G-014', sex: 'female' });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.birthDate).toBeUndefined();
  });
});

describe('animal events', () => {
  const base = { animalId, recordedAt: at };

  it('takes a weight within animal limits', () => {
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'weight', weightKg: 32.5 }).success).toBe(true);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'weight', weightKg: 0 }).success).toBe(false);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'weight' }).success).toBe(false);
  });

  it('asks what was done for a health record', () => {
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'health', note: 'Dewormed' }).success).toBe(true);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'health' }).success).toBe(false);
  });

  it('needs a destination for a transfer and a result for a check', () => {
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'transfer', toBatchId: other }).success).toBe(true);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'transfer' }).success).toBe(false);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'pregnancy', result: 'confirmed' }).success).toBe(true);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'pregnancy', result: 'maybe' }).success).toBe(false);
  });

  it('counts offspring on a birth', () => {
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'birth', offspringCount: 2 }).success).toBe(true);
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'birth', offspringCount: 0 }).success).toBe(false);
  });

  it('does not know a made-up event', () => {
    expect(animalEventInputSchema.safeParse({ ...base, kind: 'shearing' }).success).toBe(false);
  });
});

describe('animal status', () => {
  it('is alive until a death, sale or transfer', () => {
    expect(animalStatus([]).status).toBe('alive');
    expect(animalStatus([{ kind: 'weight', recordedAt: at }]).status).toBe('alive');
  });

  it('lets the latest lifecycle event decide', () => {
    const events = [
      { kind: 'mortality' as const, recordedAt: '2026-05-01T08:00:00.000Z' },
      { kind: 'sale' as const, recordedAt: '2026-05-03T08:00:00.000Z' },
    ];
    expect(animalStatus(events).status).toBe('sold');
    expect(animalStatus(events).since).toBe('2026-05-03T08:00:00.000Z');
  });

  it('follows a transfer to the new batch', () => {
    const events = [{ kind: 'transfer' as const, recordedAt: at, toBatchId: other }];
    expect(animalStatus(events)).toEqual({
      status: 'transferred',
      toBatchId: other,
      since: at,
    });
    expect(currentBatchId(batchId, events)).toBe(other);
    expect(currentBatchId(batchId, [])).toBe(batchId);
  });
});

describe('pregnancy', () => {
  const species = 'goat' as const;

  it('uses each species’ gestation', () => {
    expect(GESTATION_DAYS.goat).toBe(150);
    expect(GESTATION_DAYS.sheep).toBe(147);
  });

  it('counts down from the mating date', () => {
    const reading = currentPregnancy(
      species,
      [{ kind: 'mating', recordedAt: '2026-01-01T08:00:00.000Z' }],
      '2026-05-01',
    );
    expect(reading).toEqual({
      bredOn: '2026-01-01',
      dueOn: '2026-05-31',
      daysToGo: 30,
      confirmed: false,
    });
  });

  it('marks a confirmed check and keeps the mating date', () => {
    const reading = currentPregnancy(
      species,
      [
        { kind: 'mating', recordedAt: '2026-01-01T08:00:00.000Z' },
        { kind: 'pregnancy', recordedAt: '2026-02-01T08:00:00.000Z', result: 'confirmed' },
      ],
      '2026-05-01',
    );
    expect(reading?.confirmed).toBe(true);
    expect(reading?.dueOn).toBe('2026-05-31');
  });

  it('ends on a negative check or a birth', () => {
    const base = [{ kind: 'mating' as const, recordedAt: '2026-01-01T08:00:00.000Z' }];
    expect(
      currentPregnancy(
        species,
        [...base, { kind: 'pregnancy', recordedAt: '2026-02-01T08:00:00.000Z', result: 'negative' }],
        '2026-03-01',
      ),
    ).toBeNull();
    expect(
      currentPregnancy(
        species,
        [...base, { kind: 'birth', recordedAt: '2026-05-30T08:00:00.000Z' }],
        '2026-06-01',
      ),
    ).toBeNull();
  });

  it('forgets a mating more than two weeks past its due date', () => {
    expect(
      currentPregnancy(species, [{ kind: 'mating', recordedAt: '2026-01-01T08:00:00.000Z' }], '2026-06-20'),
    ).toBeNull();
  });
});
