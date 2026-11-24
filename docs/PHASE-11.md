# Phase 11 - Individual goats and sheep

Phase 10 made a batch know its species. A goat herd is still a count, though,
and the farm needs to follow one doe: her tag, her dam, her weighings, when she
was served, when her kid is due, and where she goes. Phase 11 adds that without
changing how a batch counts heads.

Sheep join the species list at the same time, so the small-stock screens,
transfers and weighings treat goats and sheep alike.

## Two records beside the count

| Table | What it holds |
| --- | --- |
| `animals` | One row per tagged goat or sheep: batch, tag, sex, birth date, dam, sire, breed and notes |
| `animal_events` | That animal's own history: weight, health, death, sale, transfer, mating, pregnancy check and birth |
| `batch_births` | Newborn animals added to the batch, so the head count rises |

A batch still counts heads. The two animal tables sit beside the count, and
status is derived, never stored: the latest death, sale or transfer event
decides whether an animal is alive, dead, sold or moved. A phone that missed an
event still computes the same status after the next pull.

Tags are unique inside a farm, ignoring case. A dam must be female and a sire
male, and an animal cannot be its own parent. Only goats and sheep may be
tracked one at a time; poultry and cattle stay a batch count, and the server
refuses an individual record on those batches with `species_not_tracked`.

## Keeping the count honest

Deaths, sales and transfers recorded on an animal's page also write the matching
batch event with a count of one:

| Animal action | Batch event written |
| --- | --- |
| Died | `mortality_events` |
| Sold | `bird_sales` |
| Transferred | `bird_transfers` |
| Gave birth | `batch_births` |

That keeps one ledger for the live count. The phone writes both records in the
same local save, so the batch screen is correct offline, and the server applies
the batch rules (sale date, same-species transfer, a count that cannot go below
zero) to the mirrored event as usual.

Births raise the count through `batch_births`, which the live-count SQL and the
phone's derived balance now include. A birth on Nala's page therefore raises the
goat batch by the number of kids that survived, and sales may later draw on
those animals even though they were not in the count on arrival.

## Breeding

For a female, the animal page shows the current pregnancy when one is open:

- a mating starts the clock;
- a pregnancy check either confirms it or ends it;
- a birth ends it;
- gestation is 150 days for goats and 147 for sheep;
- a mating more than two weeks past its due date is treated as missed and no
  longer shows.

Offspring are ordinary animal records whose `damId` (or `sireId`) points at the
parent. The parent's page lists them, and the batch's tag form offers the dams
and sires in the same batch or elsewhere on the farm.

## Permissions

| Work | Permission |
| --- | --- |
| Tag or edit an animal, record mating, pregnancy or birth | `manage_animals` |
| Record a weight | `record_growth` |
| Record health work | `record_vaccination` |
| Record a death | `record_mortality` |
| Record a sale | `record_sale` |
| Record a transfer | `record_transfer` |

`manage_animals` is held by the owner, farm manager and stock keeper by default,
not by a salesperson. A salesperson may still record an animal sale, but only
from their own allocation, because the mirrored batch sale follows the same
rule as any other sale.

## What changed

| Area | Change |
| --- | --- |
| Database | `0010_animals.sql`: `animals`, `animal_events`, sheep in the species check; `0011_batch_births.sql`: `batch_births` |
| Shared rules | `animals.ts`: animal and event schemas, sex labels, `animalStatus()`, `currentBatchId()`, gestation and `currentPregnancy()`; `born` joins `batchCounts()`; sheep joins `SPECIES`, weights and animal wording |
| Sync | `animals`, `animal_events` and `batch_births` entities; tracked-species, tag, dam/sire, weight, partner and transfer rules; live count includes births |
| Livestock screen | Tagged count beside each goat or sheep batch |
| Batch screen | Individual animals card, tag form with dam and sire, status and last weighing per animal, births in the history |
| Animal screen | Profile, dam/sire, age, last weight, pregnancy countdown, offspring, record actions and a timeline |
| Dashboard, reports | Live counts include births; report population and at-risk counts include them too |
| Seed | A sheep flock, seven tagged animals, weighings, health work, a confirmed pregnancy, an expected one and two births |

## Verification

```
packages/shared tests             90 tests
apps/web tests                    48 tests
pnpm typecheck                    shared, db, api and web
production web build              bundle and service worker generated
```

`apps/api` tests could not run on this machine: PGlite fails to allocate its
buffer, the same limitation recorded in earlier phases. The new API file
`apps/api/test/animals.test.ts` runs in CI and covers registration and pull
shape, sheep batches, poultry refusal, case-insensitive tags, dam/sire sex,
species weight ceilings, same-species transfers, the male-partner rule, birth
recording with a dam link, `batch_births` raising the live count, and a
salesperson being refused `manage_animals`.

The screens were exercised against the local demo server because the embedded
database cannot start here. The demo server mirrors the new tables and seeds
one goat and one sheep batch with tagged animals, a confirmed and an expected
pregnancy, and births. The walkthrough covered: the livestock list showing
`N tagged` on both batches, the batch register with tag, sex, dam and sire, the
goat profile with a confirmed pregnancy and its offspring, the sheep profile
with the 147-day gestation and ewe wording, registering a new animal, and
recording a birth - which added two to the batch live count and to the
dashboard total.

## Still open

- Poultry and cattle are not tracked individually by design; only goats and
  sheep are.
- A birth records how many young survived, but each newborn still needs its own
  tag to get an individual history.
- Milk yield, weaning and culling reasons are not modelled.
- Sales allocations remain count-based, not per animal.
