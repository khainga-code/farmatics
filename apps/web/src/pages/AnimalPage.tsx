import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import {
  ANIMAL_SEX_LABELS,
  MORTALITY_CAUSE_CATEGORIES,
  MORTALITY_CAUSE_LABELS,
  SPECIES_LABELS,
  animalEventInputSchema,
  animalWord,
  birthInputSchema,
  canSellOn,
  currentBatchId,
  currentPregnancy,
  isTrackedSpecies,
  maxWeightKg,
  mortalityInputSchema,
  recordedAtForDate,
  saleInputSchema,
  toDateOnly,
  transferInputSchema,
  type AnimalLifecycleStatus,
  type MortalityCauseCategory,
  type PregnancyResult,
} from '@farmatics/shared';
import type { NewRecord } from '@farmatics/sync';
import { useAuth } from '../auth.js';
import { AppLayout } from '../components/AppLayout.js';
import { EventDateField } from '../components/EventDateField.js';
import { Alert, Badge, Button, Field } from '../components/ui.js';
import {
  allocationBalanceFor,
  animalStatusFor,
  eventsForAnimal,
  tagOf,
  toAllocations,
  toAnimals,
  toAnimalEvents,
  toBatches,
  toReturns,
  toSales,
  useFarmData,
  type Animal,
  type AnimalEvent,
  type Batch,
} from '../local.js';
import { saveAndConfirm } from '../save.js';
import { notify } from '../toast.js';
import { formatKes } from './FinancePage.js';
import { formatDate } from './PoultryPage.js';

type Action =
  | 'weight'
  | 'health'
  | 'mortality'
  | 'sale'
  | 'transfer'
  | 'mating'
  | 'pregnancy'
  | 'birth'
  | null;

const STATUS_LABELS: Record<AnimalLifecycleStatus, string> = {
  alive: 'Alive',
  dead: 'Died',
  sold: 'Sold',
  transferred: 'Moved',
};

const STATUS_TONES: Record<AnimalLifecycleStatus, 'green' | 'red' | 'neutral'> = {
  alive: 'green',
  dead: 'red',
  sold: 'neutral',
  transferred: 'neutral',
};

export function AnimalPage() {
  const { animalId } = useParams<{ batchId: string; animalId: string }>();
  const { user, can, online } = useAuth();
  const { data, loading } = useFarmData();

  const [action, setAction] = useState<Action>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [workDate, setWorkDate] = useState(toDateOnly(new Date()));

  if (loading) {
    return (
      <AppLayout title="Animal">
        <p className="muted">Loading this phone’s records…</p>
      </AppLayout>
    );
  }

  const animals = toAnimals(data.animals);
  const animal = animals.find((item) => item.id === animalId);
  if (!animal) return <Navigate to="/poultry" replace />;

  const batches = toBatches(data.batches);
  const allAnimalEvents = toAnimalEvents(data.animal_events);
  const events = eventsForAnimal(animal.id, allAnimalEvents);
  const status = animalStatusFor(animal.id, allAnimalEvents);

  const homeBatch =
    batches.find((item) => item.id === currentBatchId(animal.batchId, events)) ??
    batches.find((item) => item.id === animal.batchId);
  if (!homeBatch) return <Navigate to="/poultry" replace />;

  const species = homeBatch.species;
  if (!isTrackedSpecies(species)) {
    return <Navigate to={`/poultry/${homeBatch.id}`} replace />;
  }

  const today = toDateOnly(new Date());
  const sellable = canSellOn(homeBatch.arrivalDate, today, species);
  const active = status.status === 'alive' || status.status === 'transferred';

  const latestWeighing = [...events].reverse().find((event) => event.kind === 'weight');
  const pregnancy =
    animal.sex === 'female'
      ? currentPregnancy(
          species,
          events.map((event) => ({
            kind: event.kind,
            recordedAt: event.recordedAt,
            result: event.pregnancyResult,
          })),
          today,
        )
      : null;

  const offspring = animals.filter(
    (item) => item.damId === animal.id || item.sireId === animal.id,
  );
  const dams = tagOf(animals, animal.damId);
  const sires = tagOf(animals, animal.sireId);
  const age = ageInDays(animal.birthDate, today);

  const transferTargets = batches.filter(
    (item) => item.id !== homeBatch.id && item.species === species,
  );
  const partners = animals.filter(
    (item) =>
      item.id !== animal.id &&
      item.sex === 'male' &&
      isTrackedSpecies(
        batches.find((batch) => batch.id === item.batchId)?.species ?? '',
      ) &&
      batches.find((batch) => batch.id === item.batchId)?.species === species &&
      ['alive', 'transferred'].includes(animalStatusFor(item.id, allAnimalEvents).status),
  );

  const sales = toSales(data.bird_sales);
  const returns = toReturns(data.bird_returns);
  const saleAllocations =
    user?.role === 'salesperson'
      ? toAllocations(data.sales_allocations)
          .filter(
            (allocation) =>
              allocation.batchId === homeBatch.id &&
              allocation.salespersonId === user.id,
          )
          .map((allocation) => ({
            id: allocation.id,
            remaining: allocationBalanceFor(allocation, sales, returns).remaining,
          }))
          .filter((allocation) => allocation.remaining > 0)
      : [];
  const saleNeedsAllocation = user?.role === 'salesperson';

  function start(next: Exclude<Action, null>) {
    setError(null);
    setWorkDate(toDateOnly(new Date()));
    setAction(next);
  }

  function fail(message: string) {
    setError(message);
    notify(message, 'error');
    setBusy(false);
  }

  async function commit(
    input: Record<string, unknown>,
    mirror: { table: string; data: Record<string, unknown> } | null,
    message: string,
  ) {
    const parsed = animalEventInputSchema.safeParse(input);
    if (!parsed.success) {
      return fail(parsed.error.issues[0]?.message ?? 'Check the entry.');
    }

    const records: NewRecord[] = [
      { table: 'animal_events', id: crypto.randomUUID(), data: parsed.data },
    ];
    if (mirror) {
      records.push({ table: mirror.table, id: crypto.randomUUID(), data: mirror.data });
    }

    setBusy(true);
    try {
      await saveAndConfirm(records, message, online);
      setError(null);
      setAction(null);
    } catch {
      fail('Could not save on this phone. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const timeline = [...events].reverse().map((event) => summarize(event, species, animals, batches));

  return (
    <AppLayout
      title={animal.name ? `${animal.tag} · ${animal.name}` : animal.tag}
      subtitle={`${SPECIES_LABELS[species]} · ${homeBatch.code} · ${ANIMAL_SEX_LABELS[animal.sex]}`}
      actions={
        <Link className="btn btn--ghost" to={`/poultry/${homeBatch.id}`}>
          Back to batch
        </Link>
      }
    >
      {error && <Alert tone="error">{error}</Alert>}

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">This animal</h2>
          <div className="chips">
            <Badge tone={STATUS_TONES[status.status]}>{STATUS_LABELS[status.status]}</Badge>
            <Badge>{ANIMAL_SEX_LABELS[animal.sex]}</Badge>
            {animal.dirty && <Badge tone="amber">Not sent</Badge>}
          </div>
        </div>
        <div className="card-body">
          <div className="status-grid">
            <Stat label="Tag" value={animal.tag} />
            <Stat label="Breed" value={animal.breed ?? '—'} />
            <Stat
              label="Born"
              value={animal.birthDate ? formatDate(animal.birthDate) : 'Unknown'}
            />
            <Stat label="Age" value={age === null ? '—' : ageLabel(age)} />
            <Stat label="Dam" value={dams ?? '—'} />
            <Stat label="Sire" value={sires ?? '—'} />
            <Stat
              label="Last weight"
              value={latestWeighing?.weightKg ? `${latestWeighing.weightKg} kg` : '—'}
            />
            <Stat label="Batch" value={<Link to={`/poultry/${homeBatch.id}`}>{homeBatch.code}</Link>} />
          </div>
          {animal.notes && <p className="muted">{animal.notes}</p>}
          {status.status === 'transferred' && (
            <Alert tone="info">
              This animal moved to {homeBatch.code}. Its earlier history stays with it.
            </Alert>
          )}
          {!active && (
            <Alert tone="warning">
              This animal is recorded as {status.status === 'dead' ? 'dead' : 'sold'}, so no new
              work can be recorded against it.
            </Alert>
          )}
        </div>
      </section>

      {pregnancy && (
        <section className="card">
          <div className="card-head">
            <h2 className="card-title">Breeding</h2>
            <Badge tone={pregnancy.confirmed ? 'green' : 'amber'}>
              {pregnancy.confirmed ? 'Confirmed' : 'Expected'}
            </Badge>
          </div>
          <div className="card-body">
            <div className="status-grid">
              <Stat label="Bred" value={formatDate(pregnancy.bredOn)} />
              <Stat label="Due" value={formatDate(pregnancy.dueOn)} />
              <Stat
                label={pregnancy.daysToGo < 0 ? 'Days late' : 'Days to go'}
                value={Math.abs(pregnancy.daysToGo)}
              />
            </div>
            <p className="muted">
              Gestation is about{' '}
              {species === 'goat' ? '150 days for goats' : '147 days for sheep'}. A mating is a
              guess until a pregnancy check confirms it.
            </p>
          </div>
        </section>
      )}

      {(offspring.length > 0 || animal.sex === 'female') && (
        <section className="card">
          <div className="card-head">
            <h2 className="card-title">Offspring</h2>
            <Badge>{offspring.length}</Badge>
          </div>
          <div className="card-body">
            {offspring.length === 0 ? (
              <p className="muted">
                No offspring are linked to this animal. When you tag a newborn in the batch,
                choose this animal as its {animal.sex === 'female' ? 'dam' : 'sire'}.
              </p>
            ) : (
              <ul className="list">
                {offspring
                  .slice()
                  .sort((left, right) => left.tag.localeCompare(right.tag))
                  .map((item) => (
                    <li className="list-item" key={item.id}>
                      <div>
                        <div className="list-title">
                          <Link to={`/poultry/${homeBatch.id}/animals/${item.id}`}>
                            {item.tag}
                          </Link>
                          {item.name && <span>{item.name}</span>}
                          <Badge>
                            {item.damId === animal.id ? 'Dam' : 'Sire'}
                          </Badge>
                        </div>
                        <div className="list-sub">
                          {item.birthDate ? `Born ${formatDate(item.birthDate)}` : 'Birth date unknown'}
                          {item.breed ? ` · ${item.breed}` : ''}
                        </div>
                      </div>
                      <div className="list-actions">
                        <Link
                          className="btn btn--ghost"
                          to={`/poultry/${homeBatch.id}/animals/${item.id}`}
                        >
                          Open
                        </Link>
                      </div>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Record work</h2>
        </div>
        <div className="card-body">
          <div className="record-date">
            <EventDateField
              value={workDate}
              onChange={setWorkDate}
              hint="Applies to any work recorded below."
            />
          </div>
          <div className="sync-actions">
            {active && can('record_growth') && (
              <Button variant="ghost" onClick={() => start('weight')}>
                Record weight
              </Button>
            )}
            {active && can('record_vaccination') && (
              <Button variant="ghost" onClick={() => start('health')}>
                Health
              </Button>
            )}
            {active && animal.sex === 'female' && can('manage_animals') && (
              <Button variant="ghost" onClick={() => start('mating')}>
                Mating
              </Button>
            )}
            {active && animal.sex === 'female' && can('manage_animals') && (
              <Button variant="ghost" onClick={() => start('pregnancy')}>
                Pregnancy check
              </Button>
            )}
            {active && animal.sex === 'female' && can('manage_animals') && (
              <Button variant="ghost" onClick={() => start('birth')}>
                Birth
              </Button>
            )}
            {active && can('record_mortality') && (
              <Button variant="ghost" onClick={() => start('mortality')}>
                Death
              </Button>
            )}
            {active && can('record_sale') && (
              <Button
                variant="ghost"
                onClick={() => start('sale')}
                disabled={!sellable || (saleNeedsAllocation && saleAllocations.length === 0)}
              >
                Sale
              </Button>
            )}
            {active && can('record_transfer') && (
              <Button
                variant="ghost"
                onClick={() => start('transfer')}
                disabled={transferTargets.length === 0}
              >
                Transfer
              </Button>
            )}
          </div>
          {active && !sellable && (
            <p className="muted">
              Sales open on {formatDate(homeBatch.arrivalDate)} for this batch.
            </p>
          )}
          {active &&
            can('record_sale') &&
            saleNeedsAllocation &&
            saleAllocations.length === 0 && (
              <p className="muted">
                No animals are allocated to you on this batch. Ask the farm manager for an
                allocation on the Sales screen.
              </p>
            )}
          {active &&
            can('record_transfer') &&
            transferTargets.length === 0 && (
              <p className="muted">
                Add another {SPECIES_LABELS[species].toLowerCase()} batch first, then this animal
                can be moved into it.
              </p>
            )}

          {action === 'weight' && (
            <WeightForm
              last={latestWeighing}
              maxKg={maxWeightKg(species)}
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ weightKg, note }) => {
                await commit(
                  {
                    kind: 'weight',
                    animalId: animal.id,
                    recordedAt: recordedAtForDate(workDate),
                    weightKg,
                    note,
                  },
                  null,
                  'Weight recorded',
                );
              }}
            />
          )}
          {action === 'health' && (
            <HealthForm
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ note }) => {
                await commit(
                  {
                    kind: 'health',
                    animalId: animal.id,
                    recordedAt: recordedAtForDate(workDate),
                    note,
                  },
                  null,
                  'Health note recorded',
                );
              }}
            />
          )}
          {action === 'mating' && (
            <MatingForm
              partners={partners}
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ partnerId, note }) => {
                await commit(
                  {
                    kind: 'mating',
                    animalId: animal.id,
                    recordedAt: recordedAtForDate(workDate),
                    partnerId,
                    note,
                  },
                  null,
                  'Mating recorded',
                );
              }}
            />
          )}
          {action === 'pregnancy' && (
            <PregnancyForm
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ result, note }) => {
                await commit(
                  {
                    kind: 'pregnancy',
                    animalId: animal.id,
                    recordedAt: recordedAtForDate(workDate),
                    result,
                    note,
                  },
                  null,
                  'Pregnancy check recorded',
                );
              }}
            />
          )}
          {action === 'birth' && (
            <BirthForm
              species={species}
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ offspringCount, note }) => {
                const recordedAt = recordedAtForDate(workDate);
                const mirror = birthInputSchema.safeParse({
                  batchId: homeBatch.id,
                  count: offspringCount,
                  note,
                  recordedAt,
                });
                if (!mirror.success) {
                  return fail(mirror.error.issues[0]?.message ?? 'Check the entry.');
                }
                await commit(
                  {
                    kind: 'birth',
                    animalId: animal.id,
                    recordedAt,
                    offspringCount,
                    note,
                  },
                  { table: 'batch_births', data: mirror.data as Record<string, unknown> },
                  'Birth recorded',
                );
              }}
            />
          )}
          {action === 'mortality' && (
            <MortalityForm
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ cause, causeCategory }) => {
                const recordedAt = recordedAtForDate(workDate);
                const mirror = mortalityInputSchema.safeParse({
                  batchId: homeBatch.id,
                  count: 1,
                  cause,
                  causeCategory,
                  recordedAt,
                });
                if (!mirror.success) {
                  return fail(mirror.error.issues[0]?.message ?? 'Check the entry.');
                }
                await commit(
                  {
                    kind: 'mortality',
                    animalId: animal.id,
                    recordedAt,
                    cause,
                    causeCategory,
                  },
                  { table: 'mortality_events', data: mirror.data as Record<string, unknown> },
                  'Death recorded',
                );
              }}
            />
          )}
          {action === 'sale' && (
            <SaleForm
              allocations={saleAllocations}
              allocationRequired={saleNeedsAllocation}
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ buyer, unitPriceKes, note, allocationId }) => {
                const recordedAt = recordedAtForDate(workDate);
                const mirror = saleInputSchema.safeParse({
                  batchId: homeBatch.id,
                  allocationId,
                  count: 1,
                  buyer,
                  unitPriceKes,
                  note,
                  recordedAt,
                });
                if (!mirror.success) {
                  return fail(mirror.error.issues[0]?.message ?? 'Check the entry.');
                }
                await commit(
                  {
                    kind: 'sale',
                    animalId: animal.id,
                    recordedAt,
                    buyer,
                    unitPriceKes,
                    note,
                  },
                  { table: 'bird_sales', data: mirror.data as Record<string, unknown> },
                  'Sale recorded',
                );
              }}
            />
          )}
          {action === 'transfer' && (
            <TransferForm
              batches={transferTargets}
              onCancel={() => setAction(null)}
              busy={busy}
              onSave={async ({ toBatchId, note }) => {
                const recordedAt = recordedAtForDate(workDate);
                const mirror = transferInputSchema.safeParse({
                  fromBatchId: homeBatch.id,
                  toBatchId,
                  count: 1,
                  note,
                  recordedAt,
                });
                if (!mirror.success) {
                  return fail(mirror.error.issues[0]?.message ?? 'Check the entry.');
                }
                await commit(
                  {
                    kind: 'transfer',
                    animalId: animal.id,
                    recordedAt,
                    toBatchId,
                    note,
                  },
                  { table: 'bird_transfers', data: mirror.data as Record<string, unknown> },
                  'Transfer recorded',
                );
              }}
            />
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">History</h2>
          <Badge>{timeline.length}</Badge>
        </div>
        <div className="card-body">
          {timeline.length === 0 ? (
            <p className="muted">Nothing recorded for this animal yet.</p>
          ) : (
            <ul className="list">
              {timeline.map((row) => (
                <li className="list-item" key={row.id}>
                  <div>
                    <div className="list-title">
                      {row.title}
                      {row.tone !== 'neutral' && <Badge tone={row.tone}>recorded</Badge>}
                    </div>
                    <div className="list-sub">{row.detail}</div>
                  </div>
                  <div className="list-sub">{formatWhen(row.at)}</div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </AppLayout>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <div className="status-label">{label}</div>
      <div className="status-value">{value}</div>
    </div>
  );
}

function formatWhen(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function ageInDays(birthDate: string | null, today: string): number | null {
  if (!birthDate) return null;
  const born = new Date(`${birthDate}T00:00:00`);
  const now = new Date(`${today}T00:00:00`);
  if (Number.isNaN(born.getTime()) || Number.isNaN(now.getTime())) return null;
  return Math.max(0, Math.round((now.getTime() - born.getTime()) / 86_400_000));
}

function ageLabel(days: number): string {
  if (days < 60) return `${days} ${days === 1 ? 'day' : 'days'}`;
  const months = Math.floor(days / 30);
  return `${months} months`;
}

function summarize(
  event: AnimalEvent,
  species: 'goat' | 'sheep',
  animals: Animal[],
  batches: Batch[],
): {
  id: string;
  at: string;
  title: string;
  detail: string;
  tone: 'neutral' | 'green' | 'amber' | 'red';
} {
  const at = event.recordedAt;
  const note = event.note;

  switch (event.kind) {
    case 'weight':
      return {
        id: event.id,
        at,
        title: `Weighed ${event.weightKg ?? '—'} kg`,
        detail: note ?? 'Weight recorded',
        tone: 'neutral',
      };
    case 'health':
      return {
        id: event.id,
        at,
        title: 'Health',
        detail: note ?? 'Treatment recorded',
        tone: 'green',
      };
    case 'mortality':
      return {
        id: event.id,
        at,
        title: 'Died',
        detail:
          [
            event.causeCategory ? MORTALITY_CAUSE_LABELS[event.causeCategory] : null,
            event.cause,
          ]
            .filter(Boolean)
            .join(' · ') || 'No cause recorded',
        tone: 'red',
      };
    case 'sale': {
      const price =
        event.unitPriceKes === null ? null : `${formatKes(event.unitPriceKes)} per animal`;
      return {
        id: event.id,
        at,
        title: 'Sold',
        detail: [event.buyer, price, note].filter(Boolean).join(' · ') || 'No buyer recorded',
        tone: 'green',
      };
    }
    case 'transfer': {
      const target = batches.find((batch) => batch.id === event.toBatchId);
      return {
        id: event.id,
        at,
        title: `Moved to ${target?.code ?? 'another batch'}`,
        detail: note ?? 'Transfer recorded',
        tone: 'neutral',
      };
    }
    case 'mating':
      return {
        id: event.id,
        at,
        title: 'Mating',
        detail:
          [tagOf(animals, event.partnerId) ?? 'Outside sire', note]
            .filter(Boolean)
            .join(' · ') || 'Mating recorded',
        tone: 'neutral',
      };
    case 'pregnancy':
      return {
        id: event.id,
        at,
        title:
          event.pregnancyResult === 'confirmed'
            ? 'Pregnancy confirmed'
            : 'Pregnancy not confirmed',
        detail: note ?? 'Pregnancy check recorded',
        tone: event.pregnancyResult === 'confirmed' ? 'green' : 'amber',
      };
    case 'birth': {
      const count = event.offspringCount ?? 0;
      return {
        id: event.id,
        at,
        title: `Gave birth to ${count} ${animalWord(species, count)}`,
        detail: note ?? 'Birth recorded',
        tone: 'green',
      };
    }
  }
}

function FormShell({
  title,
  children,
  onCancel,
}: {
  title: string;
  children: ReactNode;
  onCancel: () => void;
}) {
  return (
    <div className="record-form">
      <div className="card-head card-head--flat">
        <h3 className="card-title">{title}</h3>
        <Button variant="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {children}
    </div>
  );
}

function WeightForm({
  last,
  maxKg,
  onSave,
  onCancel,
  busy,
}: {
  last: AnimalEvent | undefined;
  maxKg: number;
  onSave: (payload: { weightKg: number; note?: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [weight, setWeight] = useState('');
  const [note, setNote] = useState('');

  return (
    <FormShell title="Record weight" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({ weightKg: Number(weight), note: note.trim() || undefined });
        }}
        noValidate
      >
        <Field
          label="Weight (kg)"
          type="number"
          inputMode="decimal"
          min={0.01}
          max={maxKg}
          step="0.01"
          value={weight}
          onChange={(event) => setWeight(event.target.value)}
          hint={
            last?.weightKg
              ? `Last reading ${last.weightKg} kg on ${formatDate(last.recordedAt.slice(0, 10))}`
              : `Recorded up to ${maxKg} kg.`
          }
          required
        />
        <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

function HealthForm({
  onSave,
  onCancel,
  busy,
}: {
  onSave: (payload: { note: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [note, setNote] = useState('');

  return (
    <FormShell title="Record health work" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({ note: note.trim() });
        }}
        noValidate
      >
        <Field
          label="What was done"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="e.g. Dewormed"
          required
        />
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

function MatingForm({
  partners,
  onSave,
  onCancel,
  busy,
}: {
  partners: Animal[];
  onSave: (payload: { partnerId?: string; note?: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [partnerId, setPartnerId] = useState('');
  const [note, setNote] = useState('');

  return (
    <FormShell title="Record mating" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({ partnerId: partnerId || undefined, note: note.trim() || undefined });
        }}
        noValidate
      >
        <div className="field">
          <label className="field-label" htmlFor="mating-partner">
            Sire
          </label>
          <select
            id="mating-partner"
            className="input"
            value={partnerId}
            onChange={(event) => setPartnerId(event.target.value)}
          >
            <option value="">Outside sire</option>
            {partners
              .slice()
              .sort((left, right) => left.tag.localeCompare(right.tag))
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.tag}
                  {item.name ? ` · ${item.name}` : ''}
                </option>
              ))}
          </select>
        </div>
        <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

function PregnancyForm({
  onSave,
  onCancel,
  busy,
}: {
  onSave: (payload: { result: PregnancyResult; note?: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [result, setResult] = useState<PregnancyResult>('confirmed');
  const [note, setNote] = useState('');

  return (
    <FormShell title="Pregnancy check" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({ result, note: note.trim() || undefined });
        }}
        noValidate
      >
        <div className="field">
          <label className="field-label" htmlFor="pregnancy-result">
            Result
          </label>
          <select
            id="pregnancy-result"
            className="input"
            value={result}
            onChange={(event) => setResult(event.target.value as PregnancyResult)}
          >
            <option value="confirmed">Pregnant</option>
            <option value="negative">Not pregnant</option>
          </select>
        </div>
        <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

function BirthForm({
  species,
  onSave,
  onCancel,
  busy,
}: {
  species: 'goat' | 'sheep';
  onSave: (payload: { offspringCount: number; note?: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [count, setCount] = useState('');
  const [note, setNote] = useState('');

  return (
    <FormShell title="Record birth" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({ offspringCount: Number(count), note: note.trim() || undefined });
        }}
        noValidate
      >
        <Field
          label="Young born"
          type="number"
          inputMode="numeric"
          min={1}
          max={20}
          value={count}
          onChange={(event) => setCount(event.target.value)}
          hint={`Count the ${species === 'goat' ? 'kids' : 'lambs'} that survived the birth.`}
          required
        />
        <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

function MortalityForm({
  onSave,
  onCancel,
  busy,
}: {
  onSave: (payload: {
    cause?: string;
    causeCategory?: MortalityCauseCategory;
  }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [cause, setCause] = useState('');
  const [category, setCategory] = useState<MortalityCauseCategory | ''>('');

  return (
    <FormShell title="Record death" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({
            cause: cause.trim() || undefined,
            causeCategory: category || undefined,
          });
        }}
        noValidate
      >
        <div className="field">
          <label className="field-label" htmlFor="animal-mortality-category">
            What happened
          </label>
          <select
            id="animal-mortality-category"
            className="input"
            value={category}
            onChange={(event) =>
              setCategory(event.target.value as MortalityCauseCategory | '')
            }
          >
            <option value="">Not sure</option>
            {MORTALITY_CAUSE_CATEGORIES.map((item) => (
              <option key={item} value={item}>
                {MORTALITY_CAUSE_LABELS[item]}
              </option>
            ))}
          </select>
        </div>
        <Field
          label="Detail (optional)"
          value={cause}
          onChange={(event) => setCause(event.target.value)}
          placeholder="e.g. Suspected pneumonia"
        />
        <Button type="submit" loading={busy}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

interface AllocationOption {
  id: string;
  remaining: number;
}

function SaleForm({
  allocations,
  allocationRequired,
  onSave,
  onCancel,
  busy,
}: {
  allocations: AllocationOption[];
  allocationRequired: boolean;
  onSave: (payload: {
    buyer?: string;
    unitPriceKes?: number;
    note?: string;
    allocationId?: string;
  }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [allocationId, setAllocationId] = useState(allocations[0]?.id ?? '');
  const [price, setPrice] = useState('');
  const [buyer, setBuyer] = useState('');
  const [note, setNote] = useState('');
  const missingAllocation = allocationRequired && !allocationId;

  return (
    <FormShell title="Record sale" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (missingAllocation) return;
          onSave({
            buyer: buyer.trim() || undefined,
            unitPriceKes: price.trim() ? Number(price) : undefined,
            note: note.trim() || undefined,
            allocationId: allocationRequired ? allocationId : undefined,
          });
        }}
        noValidate
      >
        {allocationRequired && (
          <div className="field">
            <label className="field-label" htmlFor="animal-sale-allocation">
              Allocated animals
            </label>
            <select
              id="animal-sale-allocation"
              className="input"
              value={allocationId}
              onChange={(event) => setAllocationId(event.target.value)}
            >
              {allocations.map((allocation) => (
                <option key={allocation.id} value={allocation.id}>
                  {allocation.remaining} left
                </option>
              ))}
            </select>
          </div>
        )}
        <Field
          label="Price (KES)"
          type="number"
          inputMode="decimal"
          min={0}
          step="0.01"
          value={price}
          onChange={(event) => setPrice(event.target.value)}
          hint="Leave empty only if the price is unknown."
        />
        <Field label="Buyer" value={buyer} onChange={(event) => setBuyer(event.target.value)} />
        <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
        <Button type="submit" loading={busy} disabled={missingAllocation}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}

function TransferForm({
  batches,
  onSave,
  onCancel,
  busy,
}: {
  batches: Batch[];
  onSave: (payload: { toBatchId: string; note?: string }) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const [toBatchId, setToBatchId] = useState(batches[0]?.id ?? '');
  const [note, setNote] = useState('');

  return (
    <FormShell title="Transfer animal" onCancel={onCancel}>
      <form
        className="form form--inline"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSave({ toBatchId, note: note.trim() || undefined });
        }}
        noValidate
      >
        <div className="field">
          <label className="field-label" htmlFor="animal-transfer-to">
            Receiving batch
          </label>
          <select
            id="animal-transfer-to"
            className="input"
            value={toBatchId}
            onChange={(event) => setToBatchId(event.target.value)}
          >
            {batches.map((item) => (
              <option key={item.id} value={item.id}>
                {item.code}
              </option>
            ))}
          </select>
        </div>
        <Field label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
        <Button type="submit" loading={busy} disabled={!toBatchId}>
          Save
        </Button>
      </form>
    </FormShell>
  );
}
