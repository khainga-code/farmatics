import { randomUUID } from 'node:crypto';
import { openDatabase, runMigrations } from '@farmatics/db';
import { hashSecret } from '../auth/password.js';
import { generateTempPin } from '../auth/otp.js';
import { loadEnv } from './load-env.js';

loadEnv();

if (process.env['NODE_ENV'] === 'production') {
  console.error(
    'Refusing to seed demo accounts with NODE_ENV=production. ' +
      'Register the owner on the live site instead.',
  );
  process.exit(1);
}

const OWNER_PHONE = '+254700000001';
const OWNER_PASSWORD = 'farmatics2026';
const EMPLOYEE_USERNAME = 'joseph';
const SALESPERSON_USERNAME = 'mercy';

const db = openDatabase();

try {
  await runMigrations(db.admin, { log: (m) => console.log(`[db] ${m}`) });

  const existing = await db.admin.one<{ id: string }>(
    "select id from farms where name = $1 and deleted_at is null",
    ['Dayo Farm'],
  );

  if (existing) {
    console.log('Demo farm already present. Run `pnpm db:reset` first for a clean slate.');
  } else {
    const farmId = randomUUID();
    const ownerId = randomUUID();
    const employeeId = randomUUID();
    const salespersonId = randomUUID();
    const tempPin = generateTempPin();
    const salesPin = generateTempPin();

    await db.admin.transaction(async (tx) => {
      await tx.query('select set_config($1, $2, true)', ['app.farm_id', farmId]);
      await tx.query('insert into farms (id, name) values ($1, $2)', [farmId, 'Dayo Farm']);
      await tx.query(
        `insert into users (id, farm_id, name, phone, role, password_hash)
         values ($1, $2, $3, $4, 'owner', $5)`,
        [ownerId, farmId, 'Samuel Khainga', OWNER_PHONE, await hashSecret(OWNER_PASSWORD)],
      );
      await tx.query(
        `insert into users (id, farm_id, name, phone, username, role, pin_hash, must_change_pin)
         values ($1, $2, $3, $4, $5, 'stock_keeper', $6, true)`,
        [
          employeeId,
          farmId,
          'Joseph Mwangi',
          '+254700000002',
          EMPLOYEE_USERNAME,
          await hashSecret(tempPin),
        ],
      );
      await tx.query(
        `insert into users (id, farm_id, name, phone, username, role, pin_hash, must_change_pin)
         values ($1, $2, $3, $4, $5, 'salesperson', $6, true)`,
        [
          salespersonId,
          farmId,
          'Mercy Wanjiku',
          '+254700000003',
          SALESPERSON_USERNAME,
          await hashSecret(salesPin),
        ],
      );

      // A demo flock so the poultry and feed screens have something real to
      // show on first sign-in. Arrival is 20 days ago: the second vaccination
      // is due today and its reminder is already open.
      const houseId = randomUUID();
      const batchId = randomUUID();
      const feedId = randomUUID();

      await tx.query('insert into houses (id, farm_id, name, note) values ($1, $2, $3, $4)', [
        houseId,
        farmId,
        'House 1',
        'Demo brooder house',
      ]);
      await tx.query(
        `insert into batches
           (id, farm_id, house_id, code, breed, arrival_date, initial_count, note)
         values ($1, $2, $3, $4, $5, current_date - 20, $6, $7)`,
        [batchId, farmId, houseId, 'B-2026-01', 'Ross 308', 500, 'Demo batch'],
      );
      await tx.query(
        `insert into stock_items (id, farm_id, name, category, unit, reorder_level_kg)
         values ($1, $2, $3, 'feed', 'kg', $4)`,
        [feedId, farmId, 'Growers mash', 100],
      );
      // The delivery carries its price so feed issued to the batch has a cost
      // and the batch margin is not just revenue minus expenses.
      await tx.query(
        `insert into stock_movements
           (id, farm_id, stock_item_id, kind, quantity_kg, unit_cost_kes_per_kg, batch_id, note, recorded_at, recorded_by)
         values
           ($1, $2, $3, 'receipt', 750, 62.5, null, 'Opening delivery', now() - interval '20 days', $4),
           ($5, $2, $3, 'issue', 120.5, null, $6, 'First two weeks', now() - interval '6 days', $4)`,
        [randomUUID(), farmId, feedId, ownerId, randomUUID(), batchId],
      );
      await tx.query(
        `insert into mortality_events
           (id, farm_id, batch_id, count, cause, cause_category, recorded_at, recorded_by)
         values
           ($1, $2, $3, 4, 'Heat stress', 'heat', now() - interval '12 days', $4),
           ($5, $2, $3, 3, 'Gumboro suspected', 'disease', now() - interval '3 days', $4)`,
        [randomUUID(), farmId, batchId, ownerId, randomUUID()],
      );
      await tx.query(
        `insert into vaccination_events
           (id, farm_id, batch_id, day, note, recorded_at, recorded_by)
         values ($1, $2, $3, 12, 'Gumboro', now() - interval '8 days', $4)`,
        [randomUUID(), farmId, batchId, ownerId],
      );

      // Two weighings, so the batch screen shows growth rather than a single
      // number with nothing to compare it against.
      await tx.query(
        `insert into batch_weights
           (id, farm_id, batch_id, sample_count, average_weight_kg, note, recorded_at, recorded_by)
         values
           ($1, $2, $3, 30, 0.42, 'Week one sample', now() - interval '12 days', $4),
           ($5, $2, $3, 25, 1.05, 'Day 20 sample', now(), $4)`,
        [randomUUID(), farmId, batchId, ownerId, randomUUID()],
      );

      // Goats and cattle: one batch each so the livestock screens have more
      // than poultry to show, including a cattle sale with no allocation.
      const goatHouseId = randomUUID();
      const cattleHouseId = randomUUID();
      const goatBatchId = randomUUID();
      const cattleBatchId = randomUUID();
      const roughageId = randomUUID();

      await tx.query(
        `insert into houses (id, farm_id, name, note)
         values ($1, $2, 'Goat pen', 'Demo goat housing'), ($3, $2, 'Cattle boma', 'Demo cattle housing')`,
        [goatHouseId, farmId, cattleHouseId],
      );
      await tx.query(
        `insert into batches
           (id, farm_id, house_id, code, breed, arrival_date, initial_count, species, note)
         values
           ($1, $3, $4, 'G-2026-01', 'Galla', current_date - 90, 40, 'goat', 'Demo goat herd'),
           ($2, $3, $5, 'C-2026-01', 'Friesian', current_date - 120, 12, 'cattle', 'Demo cattle herd')`,
        [goatBatchId, cattleBatchId, farmId, goatHouseId, cattleHouseId],
      );
      await tx.query(
        `insert into stock_items (id, farm_id, name, category, unit, reorder_level_kg)
         values ($1, $2, $3, 'feed', 'kg', $4)`,
        [roughageId, farmId, 'Dairy meal', 200],
      );
      await tx.query(
        `insert into stock_movements
           (id, farm_id, stock_item_id, kind, quantity_kg, batch_id, unit_cost_kes_per_kg, note, recorded_at, recorded_by)
         values
           ($1, $2, $3, 'receipt', 2000, null, 38, 'Dairy meal delivery',
            now() - interval '20 days', $6),
           ($4, $2, $3, 'issue', 250, $7, null, 'Goat herd feed',
            now() - interval '5 days', $6),
           ($5, $2, $3, 'issue', 800, $8, null, 'Cattle herd feed',
            now() - interval '5 days', $6)`,
        [randomUUID(), farmId, roughageId, randomUUID(), randomUUID(), ownerId, goatBatchId, cattleBatchId],
      );
      await tx.query(
        `insert into mortality_events
           (id, farm_id, batch_id, count, cause, cause_category, recorded_at, recorded_by)
         values
           ($1, $2, $3, 1, 'Pneumonia', 'disease', now() - interval '10 days', $5),
           ($4, $2, $6, 1, 'Bloat', 'disease', now() - interval '7 days', $5)`,
        [randomUUID(), farmId, goatBatchId, randomUUID(), ownerId, cattleBatchId],
      );
      await tx.query(
        `insert into batch_weights
           (id, farm_id, batch_id, sample_count, average_weight_kg, note, recorded_at, recorded_by)
         values
           ($1, $2, $3, 10, 28.5, 'Goat herd sample', now() - interval '30 days', $7),
           ($4, $2, $3, 10, 34.2, 'Goat herd sample', now(), $7),
           ($5, $2, $6, 12, 320, 'Cattle herd sample', now() - interval '40 days', $7),
           ($8, $2, $6, 12, 385, 'Cattle herd sample', now(), $7)`,
        [
          randomUUID(),
          farmId,
          goatBatchId,
          randomUUID(),
          randomUUID(),
          cattleBatchId,
          ownerId,
          randomUUID(),
        ],
      );
      await tx.query(
        `insert into bird_sales
           (id, farm_id, batch_id, count, buyer, note, unit_price_kes, recorded_at, recorded_by)
         values ($1, $2, $3, 2, 'Nakuru market', 'Two steers', 85000, now() - interval '5 days', $4)`,
        [randomUUID(), farmId, cattleBatchId, ownerId],
      );

      // Sheep: a second small-stock batch, so the species filter and tagged
      // animal list have more than one kind to show.
      const sheepHouseId = randomUUID();
      const sheepBatchId = randomUUID();
      await tx.query(
        `insert into houses (id, farm_id, name, note)
         values ($1, $2, 'Sheep pen', 'Demo sheep housing')`,
        [sheepHouseId, farmId],
      );
      await tx.query(
        `insert into batches
           (id, farm_id, house_id, code, breed, arrival_date, initial_count, species, note)
         values ($1, $2, $3, 'S-2026-01', 'Dorper', current_date - 120, 30, 'sheep', 'Demo sheep flock')`,
        [sheepBatchId, farmId, sheepHouseId],
      );

      // Individual goats and sheep: tags, a dam and sire, weighings, a
      // confirmed pregnancy, an expected one and births that add to the count.
      const goatDoe = randomUUID();
      const goatBuck = randomUUID();
      const goatDoe2 = randomUUID();
      const sheepEwe = randomUUID();
      const sheepRam = randomUUID();
      const sheepEwe2 = randomUUID();
      const goatKid = randomUUID();
      const sheepLamb = randomUUID();

      await tx.query(
        `insert into animals
           (id, farm_id, batch_id, tag, name, sex, birth_date, breed, notes)
         values
           ($1, $7, $8, 'G-001', 'Nala', 'female', current_date - 730, 'Galla', 'Lead doe'),
           ($2, $7, $8, 'G-002', 'Simba', 'male', current_date - 800, 'Galla', 'Breeding buck'),
           ($3, $7, $8, 'G-003', 'Zuri', 'female', current_date - 400, 'Galla', null),
           ($4, $7, $9, 'S-001', 'Lulu', 'female', current_date - 500, 'Dorper', 'Best ewe'),
           ($5, $7, $9, 'S-002', 'Rambo', 'male', current_date - 600, 'Dorper', 'Breeding ram'),
           ($6, $7, $9, 'S-003', 'Maya', 'female', current_date - 900, 'Dorper', null)`,
        [goatDoe, goatBuck, goatDoe2, sheepEwe, sheepRam, sheepEwe2, farmId, goatBatchId, sheepBatchId],
      );
      await tx.query(
        `insert into animals
           (id, farm_id, batch_id, tag, name, sex, birth_date, dam_id, sire_id, breed, notes)
         values
           ($1, $5, $6, 'G-004', 'Kito', 'female', current_date - 80, $2, $3, 'Galla', 'Kid from Nala'),
           ($4, $5, $7, 'S-004', 'Twin', 'female', current_date - 90, $8, $9, 'Dorper', 'Lamb from Maya')`,
        [goatKid, goatDoe, goatBuck, sheepLamb, farmId, goatBatchId, sheepBatchId, sheepEwe2, sheepRam],
      );

      await tx.query(
        `insert into animal_events
           (id, farm_id, animal_id, kind, weight_kg, note, recorded_at, recorded_by)
         values
           ($1, $6, $7, 'weight', 32.4, 'Condition good', now() - interval '45 days', $11),
           ($2, $6, $7, 'weight', 34.1, 'Before mating', now() - interval '20 days', $11),
           ($3, $6, $8, 'weight', 12.5, 'Growing well', now() - interval '10 days', $11),
           ($4, $6, $9, 'weight', 38.2, 'Body condition 3', now() - interval '15 days', $11),
           ($5, $6, $10, 'weight', 22.8, 'Lamb sample', now() - interval '12 days', $11)`,
        [
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          farmId,
          goatDoe,
          goatKid,
          sheepEwe,
          sheepLamb,
          ownerId,
        ],
      );
      await tx.query(
        `insert into animal_events (id, farm_id, animal_id, kind, note, recorded_at, recorded_by)
         values
           ($1, $3, $4, 'health', 'Dewormed', now() - interval '30 days', $6),
           ($2, $3, $5, 'health', 'Hoof trim', now() - interval '18 days', $6)`,
        [randomUUID(), randomUUID(), farmId, goatDoe, sheepEwe, ownerId],
      );
      await tx.query(
        `insert into animal_events
           (id, farm_id, animal_id, kind, partner_id, note, recorded_at, recorded_by)
         values
           ($1, $3, $4, 'mating', $5, 'Observed service', now() - interval '40 days', $6),
           ($2, $3, $7, 'mating', $8, 'Observed service', now() - interval '60 days', $6)`,
        [randomUUID(), randomUUID(), farmId, goatDoe, goatBuck, ownerId, sheepEwe, sheepRam],
      );
      await tx.query(
        `insert into animal_events
           (id, farm_id, animal_id, kind, pregnancy_result, note, recorded_at, recorded_by)
         values ($1, $2, $3, 'pregnancy', 'confirmed', 'Checked by vet', now() - interval '25 days', $4)`,
        [randomUUID(), farmId, goatDoe, ownerId],
      );
      await tx.query(
        `insert into animal_events
           (id, farm_id, animal_id, kind, offspring_count, note, recorded_at, recorded_by)
         values
           ($1, $3, $4, 'birth', 1, 'Kid from Nala', now() - interval '80 days', $6),
           ($2, $3, $5, 'birth', 2, 'Twins from Maya', now() - interval '90 days', $6)`,
        [randomUUID(), randomUUID(), farmId, goatDoe, sheepEwe2, ownerId],
      );
      // The births also raised each batch's head count, mirroring what the
      // phone writes when a birth is recorded.
      await tx.query(
        `insert into batch_births
           (id, farm_id, batch_id, count, note, recorded_at, recorded_by)
         values
           ($1, $3, $4, 1, 'Kid from Nala', now() - interval '80 days', $6),
           ($2, $3, $5, 2, 'Twins from Maya', now() - interval '90 days', $6)`,
        [randomUUID(), randomUUID(), farmId, goatBatchId, sheepBatchId, ownerId],
      );

      // Birds handed to the demo salesperson, so the Sales screen has data.
      const allocationId = randomUUID();
      await tx.query(
        `insert into sales_allocations
           (id, farm_id, batch_id, salesperson_id, count, note, recorded_at, recorded_by)
         values ($1, $2, $3, $4, 80, 'Demo allocation', now() - interval '2 days', $5)`,
        [allocationId, farmId, batchId, salespersonId, ownerId],
      );
      // Feed that went out with those birds, so the hand-over shows in kg too.
      await tx.query(
        `insert into stock_movements
           (id, farm_id, stock_item_id, kind, quantity_kg, batch_id, allocation_id, note, recorded_at, recorded_by)
         values ($1, $2, $3, 'issue', 60, $4, $5, 'Sent with the birds', now() - interval '2 days', $6)`,
        [randomUUID(), farmId, feedId, batchId, allocationId, ownerId],
      );

      // Money: one approved cost and one still waiting, so the finance screen
      // shows both states on first sign-in.
      const chickExpenseId = randomUUID();
      const transportExpenseId = randomUUID();

      await tx.query(
        `insert into expenses
           (id, farm_id, category, amount_kes, paid_to, method, batch_id, note, recorded_at, recorded_by)
         values
           ($1, $3, 'chicks', 18000, 'Kenya Feeds', 'cash', $4, 'Day-old chicks',
            now() - interval '20 days', $5),
           ($2, $3, 'transport', 2500, 'Boda rider', 'mpesa', $4, 'Chicks to the farm',
            now() - interval '18 days', $5)`,
        [chickExpenseId, transportExpenseId, farmId, batchId, ownerId],
      );
      await tx.query(
        `insert into expense_approvals
           (id, farm_id, expense_id, decision, note, recorded_at, recorded_by)
         values ($1, $2, $3, 'approved', 'Paid on delivery',
                 now() - interval '20 days', $4)`,
        [randomUUID(), farmId, chickExpenseId, ownerId],
      );
    });

    console.log('Demo farm created:');
    console.log(`  owner   ${OWNER_PHONE} / ${OWNER_PASSWORD}`);
    console.log(`  staff   ${EMPLOYEE_USERNAME} / ${tempPin} (must be changed at first sign-in)`);
    console.log(
      `  sales   ${SALESPERSON_USERNAME} / ${salesPin} (must be changed at first sign-in)`,
    );
  }
} finally {
  await db.close();
}
