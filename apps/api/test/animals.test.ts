import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteDb, runMigrations, type DatabaseContext, type Db } from '@farmatics/db';
import type { SyncPushRequest, SyncPushResponse, TokenBundle } from '@farmatics/shared';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { SmsSender } from '../src/auth/sms.js';

/**
 * Individual goats and sheep over the real sync endpoints.
 *
 * The rules under test: only small stock carries individual records, a tag is
 * unique inside the farm, weights respect the species, and a transfer or a
 * mating may only involve the right kind of animal.
 */

let app: FastifyInstance;
let db: Db;
let ctx: DatabaseContext;
let phoneCounter = 0;

const sms: SmsSender = { send: async () => {} };

beforeAll(async () => {
  db = createPgliteDb(':memory:');
  await runMigrations(db);
  ctx = { app: db, admin: db, driver: 'embedded', close: async () => {} };
  app = await buildApp({
    config: loadConfig({
      rateLimitEnabled: false,
      exposeOtpInResponse: true,
      jwtSecret: 'test-secret-that-is-long-enough-for-hashing',
      accessTokenTtlSeconds: 900,
    }),
    db: ctx,
    logger: false,
    sms,
  });
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await db.close();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function nextPhone(): string {
  phoneCounter += 1;
  return `0741${String(phoneCounter).padStart(6, '0')}`;
}

async function registerFarm() {
  const phone = nextPhone();
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      farmName: `Farm ${phone}`,
      ownerName: 'Owner',
      phone,
      password: 'farmatics2026',
    },
  });
  expect(registered.statusCode).toBe(201);
  const { devCode } = registered.json() as { devCode: string };
  const verified = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/verify',
    payload: { phone, code: devCode, deviceLabel: 'test phone' },
  });
  expect(verified.statusCode).toBe(201);
  return verified.json() as TokenBundle;
}

async function createSalesperson(owner: TokenBundle): Promise<TokenBundle> {
  const phone = nextPhone();
  const username = `seller${phoneCounter}`;
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/employees',
    headers: auth(owner.accessToken),
    payload: { name: 'Mercy Wanjiku', phone, username, role: 'salesperson' },
  });
  expect(created.statusCode).toBe(201);
  const { tempPin } = created.json() as { tempPin: string };
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/staff-login',
    payload: { username, pin: tempPin, deviceLabel: 'seller phone' },
  });
  expect(login.statusCode).toBe(200);
  return login.json() as TokenBundle;
}

async function push(bundle: TokenBundle, records: SyncPushRequest['records']) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/sync/push',
    headers: auth(bundle.accessToken),
    payload: { deviceId: bundle.deviceId, records },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as SyncPushResponse;
}

async function setupBatch(
  owner: TokenBundle,
  species: 'goat' | 'sheep' | 'poultry',
  code: string,
) {
  const houseId = randomUUID();
  const batchId = randomUUID();
  const response = await push(owner, [
    { table: 'houses', id: houseId, data: { name: 'Small stock house' } },
    {
      table: 'batches',
      id: batchId,
      data: {
        houseId,
        species,
        code,
        arrivalDate: '2026-01-05',
        initialCount: 40,
      },
    },
  ]);
  expect(response.results.map((result) => result.status)).toEqual(['accepted', 'accepted']);
  return { houseId, batchId };
}

async function registerAnimal(
  owner: TokenBundle,
  batchId: string,
  data: Record<string, unknown> = {},
) {
  const animalId = randomUUID();
  const response = await push(owner, [
    {
      table: 'animals',
      id: animalId,
      data: { batchId, tag: `G-${animalId.slice(0, 4)}`, sex: 'female', ...data },
    },
  ]);
  return { animalId, result: response.results[0]! };
}

describe('individual animals', () => {
  it('registers a goat and pulls it back', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-1');
    const { animalId, result } = await registerAnimal(owner, batchId, {
      tag: 'G-014',
      name: 'Malia',
      birthDate: '2025-09-01',
    });
    expect(result.status).toBe('accepted');

    const pulled = await app.inject({
      method: 'GET',
      url: '/api/v1/sync/pull?cursor=0&limit=500',
      headers: auth(owner.accessToken),
    });
    const animal = (pulled.json() as { changes: Array<{ table: string; id: string; data: Record<string, unknown> }> }).changes.find(
      (change) => change.table === 'animals' && change.id === animalId,
    );
    expect(animal?.data).toMatchObject({ batchId, tag: 'G-014', sex: 'female' });
  });

  it('accepts a sheep batch now that sheep is a species', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'sheep', 'S-BATCH-1');
    const { result } = await registerAnimal(owner, batchId, { tag: 'S-001' });
    expect(result.status).toBe('accepted');
  });

  it('refuses individual records on a poultry batch', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'poultry', 'P-BATCH-1');
    const { result } = await registerAnimal(owner, batchId);
    expect(result).toMatchObject({ status: 'rejected', reason: 'species_not_tracked' });
  });

  it('keeps tags unique inside the farm, ignoring case', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-2');
    await registerAnimal(owner, batchId, { tag: 'G-100' });
    const { result } = await registerAnimal(owner, batchId, { tag: 'g-100' });
    expect(result).toMatchObject({ status: 'rejected', reason: 'duplicate_tag' });
  });

  it('checks that a dam is female and a sire is male', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-3');
    const male = await registerAnimal(owner, batchId, { tag: 'G-M', sex: 'male' });
    const female = await registerAnimal(owner, batchId, { tag: 'G-F', sex: 'female' });

    const badDam = await registerAnimal(owner, batchId, { tag: 'G-X1', damId: male.animalId });
    expect(badDam.result).toMatchObject({ status: 'rejected', reason: 'invalid_dam' });

    const badSire = await registerAnimal(owner, batchId, {
      tag: 'G-X2',
      sireId: female.animalId,
    });
    expect(badSire.result).toMatchObject({ status: 'rejected', reason: 'invalid_sire' });
  });

  it('records a weight but caps it for the species', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'sheep', 'S-BATCH-2');
    const { animalId } = await registerAnimal(owner, batchId, { tag: 'S-200' });

    const event = (weightKg: number) =>
      push(owner, [
        {
          table: 'animal_events',
          id: randomUUID(),
          data: { animalId, kind: 'weight', weightKg, recordedAt: new Date().toISOString() },
        },
      ]);

    expect((await event(38.4)).results[0]).toMatchObject({ status: 'accepted' });
    expect((await event(180)).results[0]).toMatchObject({
      status: 'rejected',
      reason: 'invalid_weight',
    });
  });

  it('only transfers between batches of the same species', async () => {
    const owner = await registerFarm();
    const goat = await setupBatch(owner, 'goat', 'G-BATCH-4');
    const other = await setupBatch(owner, 'goat', 'G-BATCH-5');
    const poultry = await setupBatch(owner, 'poultry', 'P-BATCH-2');
    const { animalId } = await registerAnimal(owner, goat.batchId, { tag: 'G-300' });

    const transfer = (toBatchId: string) =>
      push(owner, [
        {
          table: 'animal_events',
          id: randomUUID(),
          data: {
            animalId,
            kind: 'transfer',
            toBatchId,
            recordedAt: new Date().toISOString(),
          },
        },
      ]);

    expect((await transfer(other.batchId)).results[0]).toMatchObject({ status: 'accepted' });
    expect((await transfer(poultry.batchId)).results[0]).toMatchObject({
      status: 'rejected',
      reason: 'species_mismatch',
    });
    expect((await transfer(goat.batchId)).results[0]).toMatchObject({
      status: 'rejected',
      reason: 'same_batch',
    });
  });

  it('needs a male partner for a mating', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-6');
    const doe = await registerAnimal(owner, batchId, { tag: 'G-400' });
    const otherDoe = await registerAnimal(owner, batchId, { tag: 'G-401' });
    const buck = await registerAnimal(owner, batchId, { tag: 'G-402', sex: 'male' });

    const mate = (partnerId: string) =>
      push(owner, [
        {
          table: 'animal_events',
          id: randomUUID(),
          data: {
            animalId: doe.animalId,
            kind: 'mating',
            partnerId,
            recordedAt: new Date().toISOString(),
          },
        },
      ]);

    expect((await mate(otherDoe.animalId)).results[0]).toMatchObject({
      status: 'rejected',
      reason: 'invalid_partner',
    });
    expect((await mate(buck.animalId)).results[0]).toMatchObject({ status: 'accepted' });
  });

  it('records a birth and lets the offspring name its dam', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-7');
    const dam = await registerAnimal(owner, batchId, { tag: 'G-500' });

    const birth = await push(owner, [
      {
        table: 'animal_events',
        id: randomUUID(),
        data: {
          animalId: dam.animalId,
          kind: 'birth',
          offspringCount: 2,
          recordedAt: new Date().toISOString(),
        },
      },
    ]);
    expect(birth.results[0]).toMatchObject({ status: 'accepted' });

    const kid = await registerAnimal(owner, batchId, {
      tag: 'G-501',
      birthDate: '2026-06-01',
      damId: dam.animalId,
    });
    expect(kid.result.status).toBe('accepted');
  });

  it('records a batch birth that adds to the head count', async () => {
    const owner = await registerFarm();
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-9');

    const birth = await push(owner, [
      {
        table: 'batch_births',
        id: randomUUID(),
        data: { batchId, count: 2, note: 'Twins', recordedAt: new Date().toISOString() },
      },
    ]);
    expect(birth.results[0]).toMatchObject({ status: 'accepted' });

    // 40 arrived + 2 born = 42 alive, so 41 may leave even though it is more
    // than the count on arrival.
    const sale = await push(owner, [
      {
        table: 'bird_sales',
        id: randomUUID(),
        data: {
          batchId,
          count: 41,
          unitPriceKes: 8000,
          recordedAt: new Date().toISOString(),
        },
      },
    ]);
    expect(sale.results[0]).toMatchObject({ status: 'accepted' });

    const seller = await createSalesperson(owner);
    const denied = await push(seller, [
      {
        table: 'batch_births',
        id: randomUUID(),
        data: { batchId, count: 1, recordedAt: new Date().toISOString() },
      },
    ]);
    expect(denied.results[0]).toMatchObject({ status: 'rejected', reason: 'forbidden' });
  });

  it('lets a salesperson sell an animal but not register one', async () => {
    const owner = await registerFarm();
    const seller = await createSalesperson(owner);
    const { batchId } = await setupBatch(owner, 'goat', 'G-BATCH-8');
    const { animalId } = await registerAnimal(owner, batchId, { tag: 'G-600' });

    const register = await registerAnimal(seller, batchId, { tag: 'G-601' });
    expect(register.result).toMatchObject({ status: 'rejected', reason: 'forbidden' });

    const sale = await push(seller, [
      {
        table: 'animal_events',
        id: randomUUID(),
        data: {
          animalId,
          kind: 'sale',
          buyer: 'Walk-in',
          unitPriceKes: 9000,
          recordedAt: new Date().toISOString(),
        },
      },
    ]);
    expect(sale.results[0]).toMatchObject({ status: 'accepted' });
  });
});
