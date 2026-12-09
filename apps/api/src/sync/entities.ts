import type { Db } from '@farmatics/db';
import {
  allocationInputSchema,
  animalEventInputSchema,
  animalInputSchema,
  batchInputSchema,
  birthInputSchema,
  birdReturnInputSchema,
  expenseApprovalInputSchema,
  expenseInputSchema,
  houseInputSchema,
  isTrackedSpecies,
  maxWeightKg,
  mortalityInputSchema,
  saleInputSchema,
  saleOpensOn,
  SPECIES_LABELS,
  stockItemInputSchema,
  stockMovementInputSchema,
  toDateOnly,
  transferInputSchema,
  vaccinationInputSchema,
  weightInputSchema,
  type AllocationInput,
  type AnimalEventInput,
  type AnimalInput,
  type BatchInput,
  type BirthInput,
  type BirdReturnInput,
  type ExpenseApprovalInput,
  type ExpenseInput,
  type HouseInput,
  type MortalityInput,
  type Permission,
  type Role,
  type SaleInput,
  type Species,
  type StockItemInput,
  type StockMovementInput,
  type SyncChange,
  type TransferInput,
  type VaccinationInput,
  type WeightInput,
} from '@farmatics/shared';
import { z } from 'zod';

/**
 * The sync entity registry.
 *
 * Every table a phone may push to is described here: how to validate a record,
 * who may write it, how to insert it idempotently, and how to render it back
 * for a pull. A new module means a new entry, never a new endpoint shape.
 *
 * Business rules that need other rows - "a sale before day 22", "not more
 * deaths than birds" - run inside the same tenant transaction as the insert.
 * Throwing `SyncValidationError` rolls the record back and tells the phone why,
 * without failing the rest of the batch.
 */

export class SyncValidationError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'SyncValidationError';
  }
}

export interface SyncEntityContext {
  farmId: string;
  userId: string;
  role: Role;
  deviceId: string | null;
  /** Server clock at the moment the push arrived. */
  now: Date;
}

export interface SyncEntity {
  table: string;
  /** Validates the client-supplied business fields only. */
  schema: z.ZodType<unknown>;
  /** Any one of these lets the caller write the record. */
  permissionsFor(data: unknown): Permission[];
  /**
   * Any one of these lets a pull include this table. Empty or absent means
   * every signed-in member may read it. Finance tables set this so a phone
   * without the permission never receives the rows at all.
   */
  readPermissions?: Permission[];
  insert(
    tx: Db,
    ctx: SyncEntityContext,
    id: string,
    data: unknown,
  ): Promise<{ changeSeq: string } | null>;
  toChange(row: Record<string, unknown>): SyncChange;
}

function asIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function asDateOnly(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

function num(value: unknown): number {
  return Number(value ?? 0);
}

/** Accepts any string Date.parse understands, but stores a real timestamp. */
const isoTimestamp = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Use an ISO date and time.')
  .transform((value) => new Date(value));

const probeSchema = z.object({
  label: z.string().trim().min(1, 'Give the probe a label.').max(120),
  value: z.number().int().min(-1_000_000).max(1_000_000),
  /** When the event happened, according to the phone. */
  recordedAt: isoTimestamp,
  /** The phone clock at push time; used to spot a wildly wrong device clock. */
  clientTime: isoTimestamp.optional(),
});

type ProbeInput = z.infer<typeof probeSchema>;

const probeEntity: SyncEntity = {
  table: 'probes',
  schema: probeSchema,
  permissionsFor: () => [],

  async insert(tx, ctx, id, data) {
    const input = data as ProbeInput;
    const clientTime = input.clientTime ?? ctx.now;
    const skewSeconds = Math.round((ctx.now.getTime() - clientTime.getTime()) / 1000);

    // `on conflict do nothing` is the whole idempotency story. A retried
    // outbox entry conflicts with itself, inserts nothing, and is reported
    // as a duplicate rather than being counted twice.
    const row = await tx.one<{ change_seq: string }>(
      `insert into probes
         (id, farm_id, label, value, recorded_at, recorded_by, client_time, clock_skew_seconds)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (id) do nothing
       returning change_seq`,
      [
        id,
        ctx.farmId,
        input.label,
        input.value,
        input.recordedAt,
        ctx.userId,
        clientTime,
        skewSeconds,
      ],
    );

    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'probes',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        label: row['label'],
        value: row['value'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
        clockSkewSeconds: row['clock_skew_seconds'],
      },
    };
  },
};

/** `on conflict (id) do nothing` plus the change sequence, for every table. */
async function insertOne(
  tx: Db,
  table: string,
  columns: Record<string, unknown>,
  returning = 'change_seq',
): Promise<{ change_seq: string } | null> {
  const names = Object.keys(columns);
  const params = names.map((name) => columns[name]);
  const placeholders = names.map((_, index) => `$${index + 1}`);
  return tx.one<{ change_seq: string }>(
    `insert into ${table} (${names.join(', ')})
     values (${placeholders.join(', ')})
     on conflict (id) do nothing
     returning ${returning}`,
    params,
  );
}

async function requireBatch(
  tx: Db,
  farmId: string,
  batchId: unknown,
  label = 'batch',
): Promise<{
  id: string;
  arrival_date: string;
  initial_count: number;
  species: Species;
}> {
  const row = await tx.one<{
    id: string;
    arrival_date: unknown;
    initial_count: number;
    species: Species;
  }>(
    'select id, arrival_date, initial_count, species from batches where id = $1 and farm_id = $2',
    [batchId, farmId],
  );
  if (!row) {
    throw new SyncValidationError(
      'unknown_batch',
      `That ${label} is not on this farm. Refresh and choose it again.`,
    );
  }
  return {
    id: row.id,
    arrival_date: asDateOnly(row.arrival_date)!,
    initial_count: row.initial_count,
    species: row.species,
  };
}

/** An animal plus the batch it lives in, scoped to the caller's farm. */
async function requireAnimal(
  tx: Db,
  farmId: string,
  animalId: unknown,
): Promise<{
  id: string;
  batch_id: string;
  tag: string;
  sex: 'female' | 'male';
  species: Species;
}> {
  const row = await tx.one<{
    id: string;
    batch_id: string;
    tag: string;
    sex: 'female' | 'male';
    species: Species;
  }>(
    `select a.id, a.batch_id, a.tag, a.sex, b.species
       from animals a
       join batches b on b.id = a.batch_id
      where a.id = $1 and a.farm_id = $2 and a.deleted_at is null`,
    [animalId, farmId],
  );
  if (!row) {
    throw new SyncValidationError(
      'unknown_animal',
      'That animal is not on this farm. Refresh and choose it again.',
    );
  }
  return row;
}

function animalEventPermissions(input: AnimalEventInput): Permission[] {
  switch (input.kind) {
    case 'weight':
      return ['record_growth'];
    case 'health':
      return ['record_vaccination'];
    case 'mortality':
      return ['record_mortality'];
    case 'sale':
      return ['record_sale'];
    case 'transfer':
      return ['record_transfer'];
    default:
      return ['manage_animals'];
  }
}

/**
 * Birds alive, computed from the events. The same query backs the phone's
 * display, so the server and the screen cannot disagree.
 */
async function liveCount(tx: Db, farmId: string, batchId: string): Promise<number> {
  const row = await tx.one<{ live: string }>(
    `select
       b.initial_count
       - coalesce((select sum(count) from mortality_events where batch_id = b.id and deleted_at is null), 0)
       - coalesce((select sum(count) from bird_sales where batch_id = b.id and deleted_at is null), 0)
       - coalesce((select sum(count) from bird_transfers where from_batch_id = b.id and deleted_at is null), 0)
       + coalesce((select sum(count) from bird_transfers where to_batch_id = b.id and deleted_at is null), 0)
       + coalesce((select sum(count) from batch_births where batch_id = b.id and deleted_at is null), 0)
       as live
     from batches b
     where b.id = $1 and b.farm_id = $2`,
    [batchId, farmId],
  );
  return Number(row?.live ?? 0);
}

async function assertNotNegative(tx: Db, farmId: string, batchId: string): Promise<void> {
  const live = await liveCount(tx, farmId, batchId);
  if (live < 0) {
    throw new SyncValidationError(
      'not_enough_birds',
      'That would take the batch below zero birds. Check the count and try again.',
    );
  }
}

async function requireAllocation(
  tx: Db,
  farmId: string,
  allocationId: unknown,
): Promise<{ id: string; batch_id: string; salesperson_id: string; count: number }> {
  const row = await tx.one<{
    id: string;
    batch_id: string;
    salesperson_id: string;
    count: number;
  }>(
    `select id, batch_id, salesperson_id, count
       from sales_allocations
      where id = $1 and farm_id = $2 and deleted_at is null`,
    [allocationId, farmId],
  );
  if (!row) {
    throw new SyncValidationError(
      'unknown_allocation',
      'That allocation is not on this farm. Refresh and choose it again.',
    );
  }
  return row;
}

async function allocationUsed(
  tx: Db,
  allocationId: string,
): Promise<{ sold: number; returned: number }> {
  const row = await tx.one<{ sold: string; returned: string }>(
    `select
       coalesce((select sum(count) from bird_sales
                  where allocation_id = $1 and deleted_at is null), 0) as sold,
       coalesce((select sum(count) from bird_returns
                  where allocation_id = $1 and deleted_at is null), 0) as returned`,
    [allocationId],
  );
  return { sold: Number(row?.sold ?? 0), returned: Number(row?.returned ?? 0) };
}

/**
 * Birds already promised to salespeople but not yet sold or returned. A new
 * allocation may not push this past the birds currently alive.
 */
async function batchOutstanding(tx: Db, batchId: string): Promise<number> {
  const row = await tx.one<{ outstanding: string }>(
    `select
       coalesce((select sum(count) from sales_allocations
                  where batch_id = $1 and deleted_at is null), 0)
       - coalesce((select sum(count) from bird_sales
                    where batch_id = $1 and allocation_id is not null and deleted_at is null), 0)
       - coalesce((select sum(r.count) from bird_returns r
                     join sales_allocations a on a.id = r.allocation_id
                    where a.batch_id = $1 and r.deleted_at is null), 0) as outstanding`,
    [batchId],
  );
  return Number(row?.outstanding ?? 0);
}

function eventColumns(
  ctx: SyncEntityContext,
  data: { recordedAt: string; clientTime?: string | undefined },
) {
  const clientTime = data.clientTime ? new Date(data.clientTime) : ctx.now;
  return {
    recorded_at: new Date(data.recordedAt),
    recorded_by: ctx.userId,
    client_time: clientTime,
    clock_skew_seconds: Math.round((ctx.now.getTime() - clientTime.getTime()) / 1000),
  };
}

const houseEntity: SyncEntity = {
  table: 'houses',
  schema: houseInputSchema,
  permissionsFor: () => ['manage_setup'],

  async insert(tx, ctx, id, data) {
    const input = data as HouseInput;
    const row = await insertOne(tx, 'houses', {
      id,
      farm_id: ctx.farmId,
      name: input.name,
      note: input.note ?? null,
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'houses',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: { name: row['name'], note: row['note'] },
    };
  },
};

const batchEntity: SyncEntity = {
  table: 'batches',
  schema: batchInputSchema,
  permissionsFor: () => ['manage_setup'],

  async insert(tx, ctx, id, data) {
    const input = data as BatchInput;

    const house = await tx.one<{ id: string }>(
      'select id from houses where id = $1 and farm_id = $2',
      [input.houseId, ctx.farmId],
    );
    if (!house) {
      throw new SyncValidationError(
        'unknown_house',
        'That house is not on this farm. Refresh and choose it again.',
      );
    }

    try {
      const row = await insertOne(tx, 'batches', {
        id,
        farm_id: ctx.farmId,
        house_id: input.houseId,
        species: input.species,
        code: input.code,
        breed: input.breed ?? null,
        arrival_date: input.arrivalDate,
        initial_count: input.initialCount,
        note: input.note ?? null,
      });
      return row ? { changeSeq: String(row.change_seq) } : null;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new SyncValidationError(
          'duplicate_batch_code',
          'Another batch already uses that code. Give this one a different code.',
        );
      }
      throw error;
    }
  },

  toChange(row) {
    return {
      table: 'batches',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        houseId: row['house_id'],
        species: row['species'],
        code: row['code'],
        breed: row['breed'],
        arrivalDate: asDateOnly(row['arrival_date']),
        initialCount: num(row['initial_count']),
        status: row['status'],
        note: row['note'],
      },
    };
  },
};

const mortalityEntity: SyncEntity = {
  table: 'mortality_events',
  schema: mortalityInputSchema,
  permissionsFor: () => ['record_mortality'],

  async insert(tx, ctx, id, data) {
    const input = data as MortalityInput;
    await requireBatch(tx, ctx.farmId, input.batchId);

    const row = await insertOne(tx, 'mortality_events', {
      id,
      farm_id: ctx.farmId,
      batch_id: input.batchId,
      count: input.count,
      cause: input.cause ?? null,
      cause_category: input.causeCategory ?? null,
      ...eventColumns(ctx, input),
    });
    if (!row) return null;

    await assertNotNegative(tx, ctx.farmId, input.batchId);
    return { changeSeq: String(row.change_seq) };
  },

  toChange(row) {
    return {
      table: 'mortality_events',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        count: num(row['count']),
        cause: row['cause'],
        causeCategory: row['cause_category'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const birthEntity: SyncEntity = {
  table: 'batch_births',
  schema: birthInputSchema,
  permissionsFor: () => ['manage_animals'],

  async insert(tx, ctx, id, data) {
    const input = data as BirthInput;
    await requireBatch(tx, ctx.farmId, input.batchId);

    const row = await insertOne(tx, 'batch_births', {
      id,
      farm_id: ctx.farmId,
      batch_id: input.batchId,
      count: input.count,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'batch_births',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        count: num(row['count']),
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const transferEntity: SyncEntity = {
  table: 'bird_transfers',
  schema: transferInputSchema,
  permissionsFor: () => ['record_transfer'],

  async insert(tx, ctx, id, data) {
    const input = data as TransferInput;
    const from = await requireBatch(tx, ctx.farmId, input.fromBatchId, 'batch');
    const to = await requireBatch(tx, ctx.farmId, input.toBatchId, 'receiving batch');
    if (from.species !== to.species) {
      throw new SyncValidationError(
        'species_mismatch',
        'Move animals only into a batch of the same species.',
      );
    }

    const row = await insertOne(tx, 'bird_transfers', {
      id,
      farm_id: ctx.farmId,
      from_batch_id: input.fromBatchId,
      to_batch_id: input.toBatchId,
      count: input.count,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    if (!row) return null;

    await assertNotNegative(tx, ctx.farmId, input.fromBatchId);
    return { changeSeq: String(row.change_seq) };
  },

  toChange(row) {
    return {
      table: 'bird_transfers',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        fromBatchId: row['from_batch_id'],
        toBatchId: row['to_batch_id'],
        count: num(row['count']),
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const saleEntity: SyncEntity = {
  table: 'bird_sales',
  schema: saleInputSchema,
  permissionsFor: () => ['record_sale'],

  async insert(tx, ctx, id, data) {
    const input = data as SaleInput;
    const batch = await requireBatch(tx, ctx.farmId, input.batchId);

    // Poultry wait out brooding until day 22. Goats and cattle may leave from
    // arrival. Compare the day the sale happened, not the day the phone
    // happened to reconnect.
    const saleDate = toDateOnly(input.recordedAt);
    const opensOn = saleOpensOn(batch.arrival_date, batch.species);
    if (saleDate < opensOn) {
      throw new SyncValidationError(
        'sale_too_early',
        batch.species === 'poultry'
          ? `Birds from this batch can be sold from ${opensOn} (day 22).`
          : `Animals from this batch can be sold from its arrival day, ${opensOn}.`,
      );
    }

    // A salesperson sells only from their own allocation. The owner and the
    // farm manager may still record a walk-in sale with no allocation.
    if (input.allocationId) {
      const allocation = await requireAllocation(tx, ctx.farmId, input.allocationId);
      if (allocation.batch_id !== input.batchId) {
        throw new SyncValidationError(
          'allocation_mismatch',
          'That allocation belongs to a different batch.',
        );
      }
      if (ctx.role === 'salesperson' && allocation.salesperson_id !== ctx.userId) {
        throw new SyncValidationError(
          'not_your_allocation',
          'Those birds were allocated to another salesperson.',
        );
      }
      const used = await allocationUsed(tx, allocation.id);
      if (used.sold + used.returned + input.count > allocation.count) {
        throw new SyncValidationError(
          'not_enough_allocated',
          `Only ${allocation.count - used.sold - used.returned} birds are left on that allocation.`,
        );
      }
    } else if (ctx.role === 'salesperson') {
      throw new SyncValidationError(
        'allocation_required',
        'Sell from your allocation so the farm can see which birds left with you.',
      );
    }

    const row = await insertOne(tx, 'bird_sales', {
      id,
      farm_id: ctx.farmId,
      batch_id: input.batchId,
      allocation_id: input.allocationId ?? null,
      count: input.count,
      buyer: input.buyer ?? null,
      note: input.note ?? null,
      unit_price_kes: input.unitPriceKes ?? null,
      ...eventColumns(ctx, input),
    });
    if (!row) return null;

    await assertNotNegative(tx, ctx.farmId, input.batchId);
    return { changeSeq: String(row.change_seq) };
  },

  toChange(row) {
    return {
      table: 'bird_sales',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        allocationId: row['allocation_id'],
        count: num(row['count']),
        buyer: row['buyer'],
        note: row['note'],
        unitPriceKes: row['unit_price_kes'] === null ? null : num(row['unit_price_kes']),
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const vaccinationEntity: SyncEntity = {
  table: 'vaccination_events',
  schema: vaccinationInputSchema,
  permissionsFor: () => ['record_vaccination'],

  async insert(tx, ctx, id, data) {
    const input = data as VaccinationInput;
    await requireBatch(tx, ctx.farmId, input.batchId);

    const row = await insertOne(tx, 'vaccination_events', {
      id,
      farm_id: ctx.farmId,
      batch_id: input.batchId,
      day: input.day,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'vaccination_events',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        day: num(row['day']),
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const stockItemEntity: SyncEntity = {
  table: 'stock_items',
  schema: stockItemInputSchema,
  permissionsFor: () => ['manage_setup', 'receive_stock'],

  async insert(tx, ctx, id, data) {
    const input = data as StockItemInput;
    const row = await insertOne(tx, 'stock_items', {
      id,
      farm_id: ctx.farmId,
      name: input.name,
      category: input.category,
      unit: 'kg',
      reorder_level_kg: input.reorderLevelKg ?? null,
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'stock_items',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        name: row['name'],
        category: row['category'],
        unit: row['unit'],
        reorderLevelKg: row['reorder_level_kg'] === null ? null : num(row['reorder_level_kg']),
        active: row['active'],
      },
    };
  },
};

const stockMovementEntity: SyncEntity = {
  table: 'stock_movements',
  schema: stockMovementInputSchema,
  permissionsFor(data) {
    const kind = (data as { kind?: string }).kind;
    if (kind === 'adjustment') return ['manage_setup'];
    if (kind === 'receipt') return ['receive_stock'];
    return ['reserve_feed', 'record_feeding'];
  },

  async insert(tx, ctx, id, data) {
    const input = data as StockMovementInput;

    const item = await tx.one<{ id: string }>(
      'select id from stock_items where id = $1 and farm_id = $2',
      [input.stockItemId, ctx.farmId],
    );
    if (!item) {
      throw new SyncValidationError(
        'unknown_stock_item',
        'That feed is not on this farm. Refresh and choose it again.',
      );
    }
    if (input.batchId) await requireBatch(tx, ctx.farmId, input.batchId);

    // Feed handed to a salesperson must belong to the same batch as the
    // allocation, or the two records would describe different birds.
    if (input.allocationId) {
      const allocation = await requireAllocation(tx, ctx.farmId, input.allocationId);
      if (allocation.batch_id !== input.batchId) {
        throw new SyncValidationError(
          'allocation_mismatch',
          'That allocation belongs to a different batch.',
        );
      }
    }

    const row = await insertOne(tx, 'stock_movements', {
      id,
      farm_id: ctx.farmId,
      stock_item_id: input.stockItemId,
      kind: input.kind,
      quantity_kg: input.quantityKg,
      unit_cost_kes_per_kg: input.unitCostKesPerKg ?? null,
      batch_id: input.batchId ?? null,
      allocation_id: input.allocationId ?? null,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'stock_movements',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        stockItemId: row['stock_item_id'],
        kind: row['kind'],
        quantityKg: num(row['quantity_kg']),
        unitCostKesPerKg:
          row['unit_cost_kes_per_kg'] === null ? null : num(row['unit_cost_kes_per_kg']),
        batchId: row['batch_id'],
        allocationId: row['allocation_id'],
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const weightEntity: SyncEntity = {
  table: 'batch_weights',
  schema: weightInputSchema,
  permissionsFor: () => ['record_growth'],

  async insert(tx, ctx, id, data) {
    const input = data as WeightInput;
    const batch = await requireBatch(tx, ctx.farmId, input.batchId);

    // Broilers, goats and cattle sit an order of magnitude apart. The shared
    // schema guards the absolute limit; this guard knows the species.
    if (input.averageWeightKg > maxWeightKg(batch.species)) {
      throw new SyncValidationError(
        'invalid_weight',
        `That is too heavy for ${SPECIES_LABELS[batch.species].toLowerCase()}. Check the weight and the units.`,
      );
    }

    const row = await insertOne(tx, 'batch_weights', {
      id,
      farm_id: ctx.farmId,
      batch_id: input.batchId,
      sample_count: input.sampleCount,
      average_weight_kg: input.averageWeightKg,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'batch_weights',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        sampleCount: num(row['sample_count']),
        averageWeightKg: num(row['average_weight_kg']),
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const expenseEntity: SyncEntity = {
  table: 'expenses',
  schema: expenseInputSchema,
  permissionsFor: () => ['record_expense'],
  // The cash book is read-only to the people who run the money. A stock
  // keeper's phone never pulls these rows.
  readPermissions: ['view_finance', 'record_expense'],

  async insert(tx, ctx, id, data) {
    const input = data as ExpenseInput;
    if (input.batchId) await requireBatch(tx, ctx.farmId, input.batchId);

    const row = await insertOne(tx, 'expenses', {
      id,
      farm_id: ctx.farmId,
      category: input.category,
      amount_kes: input.amountKes,
      paid_to: input.paidTo ?? null,
      method: input.method,
      batch_id: input.batchId ?? null,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'expenses',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        category: row['category'],
        amountKes: num(row['amount_kes']),
        paidTo: row['paid_to'],
        method: row['method'],
        batchId: row['batch_id'],
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const expenseApprovalEntity: SyncEntity = {
  table: 'expense_approvals',
  schema: expenseApprovalInputSchema,
  permissionsFor: () => ['approve_expense'],
  readPermissions: ['view_finance', 'record_expense'],

  async insert(tx, ctx, id, data) {
    const input = data as ExpenseApprovalInput;

    const expense = await tx.one<{ id: string }>(
      'select id from expenses where id = $1 and farm_id = $2 and deleted_at is null',
      [input.expenseId, ctx.farmId],
    );
    if (!expense) {
      throw new SyncValidationError(
        'unknown_expense',
        'That expense is not on this farm. Refresh and try again.',
      );
    }

    try {
      const row = await insertOne(tx, 'expense_approvals', {
        id,
        farm_id: ctx.farmId,
        expense_id: input.expenseId,
        decision: input.decision,
        note: input.note ?? null,
        ...eventColumns(ctx, input),
      });
      return row ? { changeSeq: String(row.change_seq) } : null;
    } catch (error) {
      // An expense has one decision. A second, different decision collides with
      // the partial unique index rather than overwriting the first.
      if ((error as { code?: string }).code === '23505') {
        throw new SyncValidationError(
          'already_decided',
          'This expense already has a decision.',
        );
      }
      throw error;
    }
  },

  toChange(row) {
    return {
      table: 'expense_approvals',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        expenseId: row['expense_id'],
        decision: row['decision'],
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const allocationEntity: SyncEntity = {
  table: 'sales_allocations',
  schema: allocationInputSchema,
  permissionsFor: () => ['allocate_stock'],

  async insert(tx, ctx, id, data) {
    const input = data as AllocationInput;
    const batch = await requireBatch(tx, ctx.farmId, input.batchId);

    // A salesperson may be recorded by name and phone and never signs in.
    // If an account-backed salesperson is named instead, they must be active
    // on this farm.
    if (input.salespersonId) {
      const person = await tx.one<{ id: string; role: string }>(
        `select id, role from users
          where id = $1 and farm_id = $2 and deleted_at is null and status = 'active'`,
        [input.salespersonId, ctx.farmId],
      );
      if (!person || person.role !== 'salesperson') {
        throw new SyncValidationError(
          'unknown_salesperson',
          'Choose an active salesperson on this farm.',
        );
      }
    }

    // Never promise more birds than the batch has alive. Allocating does not
    // remove them from the flock; a sale does.
    const live = await liveCount(tx, ctx.farmId, batch.id);
    const outstanding = await batchOutstanding(tx, batch.id);
    if (outstanding + input.count > live) {
      throw new SyncValidationError(
        'not_enough_birds',
        `Only ${Math.max(live - outstanding, 0)} birds are free to allocate from this batch.`,
      );
    }

    const row = await insertOne(tx, 'sales_allocations', {
      id,
      farm_id: ctx.farmId,
      batch_id: input.batchId,
      salesperson_id: input.salespersonId ?? null,
      salesperson_name: input.salespersonName ?? null,
      salesperson_phone: input.salespersonPhone ?? null,
      count: input.count,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'sales_allocations',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        salespersonId: row['salesperson_id'],
        salespersonName: row['salesperson_name'],
        salespersonPhone: row['salesperson_phone'],
        count: num(row['count']),
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const birdReturnEntity: SyncEntity = {
  table: 'bird_returns',
  schema: birdReturnInputSchema,
  permissionsFor: () => ['record_return'],

  async insert(tx, ctx, id, data) {
    const input = data as BirdReturnInput;
    const allocation = await requireAllocation(tx, ctx.farmId, input.allocationId);

    if (ctx.role === 'salesperson' && allocation.salesperson_id !== ctx.userId) {
      throw new SyncValidationError(
        'not_your_allocation',
        'Those birds were allocated to another salesperson.',
      );
    }

    const used = await allocationUsed(tx, allocation.id);
    if (used.sold + used.returned + input.count > allocation.count) {
      throw new SyncValidationError(
        'not_enough_allocated',
        `Only ${allocation.count - used.sold - used.returned} birds are left on that allocation.`,
      );
    }

    const row = await insertOne(tx, 'bird_returns', {
      id,
      farm_id: ctx.farmId,
      allocation_id: input.allocationId,
      count: input.count,
      reason: input.reason ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'bird_returns',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        allocationId: row['allocation_id'],
        count: num(row['count']),
        reason: row['reason'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const animalEntity: SyncEntity = {
  table: 'animals',
  schema: animalInputSchema,
  permissionsFor: () => ['manage_animals'],

  async insert(tx, ctx, id, data) {
    const input = data as AnimalInput;
    const batch = await requireBatch(tx, ctx.farmId, input.batchId);

    // Individual records are for the small stock: poultry and cattle are
    // counted as a batch only.
    if (!isTrackedSpecies(batch.species)) {
      throw new SyncValidationError(
        'species_not_tracked',
        'Individual animals are for goats and sheep. Record poultry and cattle as a batch count.',
      );
    }

    if (input.damId) {
      if (input.damId === id) {
        throw new SyncValidationError('invalid_dam', 'An animal cannot be its own dam.');
      }
      const dam = await requireAnimal(tx, ctx.farmId, input.damId);
      if (dam.sex !== 'female') {
        throw new SyncValidationError('invalid_dam', 'A dam must be a female animal.');
      }
    }

    if (input.sireId) {
      if (input.sireId === id) {
        throw new SyncValidationError('invalid_sire', 'An animal cannot be its own sire.');
      }
      const sire = await requireAnimal(tx, ctx.farmId, input.sireId);
      if (sire.sex !== 'male') {
        throw new SyncValidationError('invalid_sire', 'A sire must be a male animal.');
      }
    }

    try {
      const row = await insertOne(tx, 'animals', {
        id,
        farm_id: ctx.farmId,
        batch_id: input.batchId,
        tag: input.tag,
        name: input.name ?? null,
        sex: input.sex,
        birth_date: input.birthDate ?? null,
        dam_id: input.damId ?? null,
        sire_id: input.sireId ?? null,
        breed: input.breed ?? null,
        notes: input.notes ?? null,
      });
      return row ? { changeSeq: String(row.change_seq) } : null;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new SyncValidationError(
          'duplicate_tag',
          'Another animal already uses that tag. Give this one a different tag.',
        );
      }
      throw error;
    }
  },

  toChange(row) {
    return {
      table: 'animals',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        batchId: row['batch_id'],
        tag: row['tag'],
        name: row['name'],
        sex: row['sex'],
        birthDate: asDateOnly(row['birth_date']),
        damId: row['dam_id'],
        sireId: row['sire_id'],
        breed: row['breed'],
        notes: row['notes'],
      },
    };
  },
};

const animalEventEntity: SyncEntity = {
  table: 'animal_events',
  schema: animalEventInputSchema,
  permissionsFor: (data) => animalEventPermissions(data as AnimalEventInput),

  async insert(tx, ctx, id, data) {
    const input = data as AnimalEventInput;
    const animal = await requireAnimal(tx, ctx.farmId, input.animalId);

    if (input.kind === 'weight' && input.weightKg > maxWeightKg(animal.species)) {
      throw new SyncValidationError(
        'invalid_weight',
        `That is too heavy for ${SPECIES_LABELS[animal.species].toLowerCase()}. Check the weight and the units.`,
      );
    }

    if (input.kind === 'transfer') {
      if (input.toBatchId === animal.batch_id) {
        throw new SyncValidationError(
          'same_batch',
          'The animal is already in that batch. Choose a different batch.',
        );
      }
      const target = await requireBatch(tx, ctx.farmId, input.toBatchId, 'batch');
      if (target.species !== animal.species) {
        throw new SyncValidationError(
          'species_mismatch',
          `Choose a ${SPECIES_LABELS[animal.species].toLowerCase()} batch for this animal.`,
        );
      }
    }

    if (input.kind === 'mating' && input.partnerId) {
      const partner = await requireAnimal(tx, ctx.farmId, input.partnerId);
      if (partner.id === animal.id) {
        throw new SyncValidationError('invalid_partner', 'Choose another animal as the partner.');
      }
      if (partner.sex !== 'male') {
        throw new SyncValidationError('invalid_partner', 'The partner must be a male animal.');
      }
      if (partner.species !== animal.species) {
        throw new SyncValidationError(
          'species_mismatch',
          'The partner must be the same kind of animal.',
        );
      }
    }

    const row = await insertOne(tx, 'animal_events', {
      id,
      farm_id: ctx.farmId,
      animal_id: animal.id,
      kind: input.kind,
      weight_kg: input.kind === 'weight' ? input.weightKg : null,
      cause: input.kind === 'mortality' ? (input.cause ?? null) : null,
      cause_category:
        input.kind === 'mortality' ? (input.causeCategory ?? null) : null,
      buyer: input.kind === 'sale' ? (input.buyer ?? null) : null,
      unit_price_kes: input.kind === 'sale' ? (input.unitPriceKes ?? null) : null,
      to_batch_id: input.kind === 'transfer' ? input.toBatchId : null,
      partner_id: input.kind === 'mating' ? (input.partnerId ?? null) : null,
      pregnancy_result: input.kind === 'pregnancy' ? input.result : null,
      offspring_count: input.kind === 'birth' ? input.offspringCount : null,
      note: input.note ?? null,
      ...eventColumns(ctx, input),
    });
    return row ? { changeSeq: String(row.change_seq) } : null;
  },

  toChange(row) {
    return {
      table: 'animal_events',
      id: String(row['id']),
      changeSeq: String(row['change_seq']),
      deletedAt: asIso(row['deleted_at']),
      data: {
        animalId: row['animal_id'],
        kind: row['kind'],
        weightKg: row['weight_kg'] === null ? null : num(row['weight_kg']),
        cause: row['cause'],
        causeCategory: row['cause_category'],
        buyer: row['buyer'],
        unitPriceKes: row['unit_price_kes'] === null ? null : num(row['unit_price_kes']),
        toBatchId: row['to_batch_id'],
        partnerId: row['partner_id'],
        pregnancyResult: row['pregnancy_result'],
        offspringCount:
          row['offspring_count'] === null ? null : num(row['offspring_count']),
        note: row['note'],
        recordedAt: asIso(row['recorded_at']),
        recordedBy: row['recorded_by'],
        clientTime: asIso(row['client_time']),
      },
    };
  },
};

const ENTITIES: SyncEntity[] = [
  probeEntity,
  houseEntity,
  batchEntity,
  animalEntity,
  animalEventEntity,
  mortalityEntity,
  birthEntity,
  transferEntity,
  saleEntity,
  allocationEntity,
  birdReturnEntity,
  vaccinationEntity,
  stockItemEntity,
  stockMovementEntity,
  weightEntity,
  expenseEntity,
  expenseApprovalEntity,
];

export function findEntity(table: string): SyncEntity | undefined {
  return ENTITIES.find((entity) => entity.table === table);
}

export function syncedEntityNames(): string[] {
  return ENTITIES.map((entity) => entity.table);
}

export const entitySchemas = {
  probes: probeSchema,
  houses: houseInputSchema,
  batches: batchInputSchema,
  animals: animalInputSchema,
  animal_events: animalEventInputSchema,
  mortality_events: mortalityInputSchema,
  batch_births: birthInputSchema,
  bird_transfers: transferInputSchema,
  bird_sales: saleInputSchema,
  sales_allocations: allocationInputSchema,
  bird_returns: birdReturnInputSchema,
  vaccination_events: vaccinationInputSchema,
  stock_items: stockItemInputSchema,
  stock_movements: stockMovementInputSchema,
  batch_weights: weightInputSchema,
  expenses: expenseInputSchema,
  expense_approvals: expenseApprovalInputSchema,
} as const;

export type ProbeData = z.infer<typeof probeSchema>;
