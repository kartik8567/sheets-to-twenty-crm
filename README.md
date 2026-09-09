# Google Sheets → Twenty CRM

A one-way migrator and live sync that moves a sales follow-up pipeline out of a
Google Sheet and into [Twenty CRM](https://twenty.com), then keeps it there.
Node 18+, zero dependencies.

Built for a real migration: a sheet-based lead pipeline with 12 stages, a
re-enquiry log and a decade of accumulated data-entry quirks, mapped onto
Twenty's People / Opportunities / Notes model without losing anything.

> **Sample data only.** `data/*.sample.csv` are invented rows that match the real
> sheet's column layout exactly. No real lead data is in this repository, and
> `data/*.csv` is gitignored so a live export never gets committed by accident.

## What gets migrated

| Sheet | Twenty | Count |
| --- | --- | --- |
| Leads tab (one row per lead) | **Person** — name, email, phone, city + 12 custom fields | 29 |
| Leads tab (one row per lead) | **Opportunity** — stage, next follow-up, amount, linked to the person as point of contact | 29 |
| Leads `Notes` column | **Note** attached to the person | 25 |
| Follow-ups tab (re-enquiry log) | **Note** attached to the person | 14 |

Not migrated: the My Day / Dashboard / Lists tabs (formulas and dropdowns, rebuilt natively by
Twenty's views), the Reps tab (Twenty workspace members are invited, not created via API), and
Settings (sheet automation config with no Twenty equivalent).

## Field mapping

**Person** — `name` (split on first space), `emails`, `phones`, plus 14 custom fields:
`city`, `country`, `leadId`, `sourceTag`, `courseInterest`, `courseCode`, `temperature` (select),
`leadScore`, `leadGrade` (select), `campaign`, `ownerEmail`, `reEnquiries`, `dripStatus`, `enquiredAt`.

`city` and `country` are custom here: this Twenty version has no standard `city` on person, only
the People Data Labs enrichment address block, which is not ours to write into.

**Opportunity** — `name` (`"<lead> — <course>"`), `stage`, `closeDate`, `amount` (INR),
`pointOfContactId`, plus custom fields `leadId`, `sourceTag`, `nextAction`, `attempts`,
`lostReason`, `ownerEmail`, `nextFollowUp`.

`leadId` is carried on both objects. It is what makes re-runs safe and what `verify` and
`rollback` match on.

**Stages.** The sheet has 12 stages (New → Junk); Twenty ships with 5. `schema` appends the
missing ones to the built-in Opportunity `stage` field, keeping any options already there. If
your role cannot edit standard fields, it prints the list to add by hand and the load falls
back to leaving `stage` unset rather than failing.

**Times.** The sheet stores IST wall-clock with no zone. Every timestamp is written with an
explicit `+05:30` offset so Twenty stores the instant the team meant.

**Phones.** Twenty rejects a phone whose ISO country and dialling code disagree. The sheet's
"Country Code" is treated as the phone's dialling code and the ISO is derived from it; the
lead's *location* goes to the separate `country` field. So a Melbourne-based lead with a `+91`
mobile keeps the Indian number and is still recorded as living in Australia.

**Note links.** This Twenty version attaches notes through a morph relation
(`noteTargets.targetPersonId`), not the older `personId`. The loader reads the join column out
of the metadata, so it works either way.

## Running it

```bash
cd twenty-migration
cp .env.example .env        # then paste your API key in
node migrate.mjs preview    # offline — no key needed, shows every payload
node migrate.mjs check      # confirms the key works, lists what schema is missing
node migrate.mjs schema     # creates the 19 custom fields + stage options
node migrate.mjs plan       # dry run against the real workspace
node migrate.mjs load --limit 3   # trial run with 3 leads
node migrate.mjs verify     # check those 3 landed correctly
node migrate.mjs load       # the rest
node migrate.mjs verify
```

Get the API key from **Settings → APIs & Webhooks → Create API key** in Twenty.

### Flags

- `--limit N` — only process the first N leads. Use it for a trial run.
- `--verbose` — log every HTTP call and full error bodies.
- `--yes` — required by `rollback` to actually delete.

### Undo

```bash
node migrate.mjs rollback --yes
```

Deletes every record listed in `state.json` — the notes, opportunities and people this
migration created — and nothing else. It cannot remove the custom fields; delete those in
Settings → Data model if you want a clean slate.

## Safety properties

- **Idempotent.** Re-running `load` matches on `leadId` first, then email, and skips anything
  already in Twenty. `state.json` records every id created.
- **Rate limited.** Requests are spaced to stay under Twenty's 100/min cap, with backoff on
  429 and 5xx. Batches are chunked to the 60-record API limit.
- **Nothing is written before `load`.** `preview`, `check`, `plan` and `verify` are read-only.

## Known data issues (surfaced by `preview`, migrated as-is)

Real pipelines are messy. `preview` reports these rather than silently dropping them;
the sample data reproduces each one so you can see the handling:

- **L0001** — the name is `900112`, a numeric mis-capture. Its note says the lead is cold while
  its stage is still `New`.
- **L0006** — Nikhil Raut lives in Melbourne but carries a `+91` Indian mobile. Phone stored as
  `+91 / IN`, country stored as Australia. Nothing lost, but confirm which is right.
- **L0007** — the phone is `912`, only three digits.

Fix these in the sheet and re-run, or fix them in Twenty afterwards.

## Keeping Twenty up to date automatically

`automation/` holds an Apps Script that pushes new leads into Twenty every 10 minutes, straight
from the sheet, with no CSV export and no local run. Install that and the manual refresh below
is only needed for a backfill. See [automation/README.md](automation/README.md).

## Source data

The migrator reads `data/leads.csv` (the Leads tab) and `data/followups.csv`
(the Follow-ups tab). Neither is committed — `data/*.csv` is gitignored so a live
export can never be pushed by mistake.

To try it without a sheet, use the committed samples:

```bash
cp data/leads.sample.csv     data/leads.csv
cp data/followups.sample.csv data/followups.csv
node migrate.mjs preview        # read-only, no API key needed
```

To use your own sheet: File → Download → CSV in Sheets (this exports the *first*
tab only, so the Follow-ups tab needs a second export or a manual copy), drop both
files in `data/`, then run `load` — existing leads are matched on `leadId` and
skipped, so only new ones are created.

If the sheet keeps pulling new leads from its own upstream source, decide whether
Twenty or the sheet is the system of record before turning a team loose on it —
running both live will drift.

## Licence

MIT — see [LICENSE](LICENSE).
