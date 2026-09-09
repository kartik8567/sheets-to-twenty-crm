# Live sync: CRM sheet → Twenty

`Code.gs` is a Google Apps Script that pushes **new** leads into Twenty on its own, every 10
minutes, from Google's servers. No laptop, no CSV export, no `migrate.mjs` run.

It replaces the manual step in [`../README.md`](../README.md). The bulk migrator stays as it is
— use it for a one-off backfill or a rollback; this is for everything from now on.

## The chain, once this is installed

```
New-leads sheet (upstream capture sheet)
      │  every 10 min — the sheet's own existing Apps Script
      ▼
Sales Follow-up CRM sheet (your sheet id)    ← Code.gs lives here
      │  every 10 min — Code.gs
      ▼
Twenty CRM
```

## Setup (about five minutes, once)

The script targets the CRM sheet **by id** (`CONFIG.spreadsheetId`), so it works whether the
project is bound to that sheet or standalone. Paste it wherever is convenient.

1. Apps Script project → add a file (**+ → Script**) and paste in all of [`Code.gs`](Code.gs).
   If you are adding it to the CRM sheet's own project, leave its existing scripts alone — this
   is a separate file alongside them.
2. **Project Settings** (the ⚙ in the left rail) → **Script Properties** → **Add script property**:
   `TWENTY_API_KEY` = your key from **Twenty → Settings → APIs & Webhooks → Create API key**.
   The key lives here, never in the code.
3. Back in the editor, **Save**. There is no Deploy step — time triggers run saved code.
4. Pick `checkSetup` from the function dropdown and **Run**. Approve the Google authorization
   prompt the first time; the warning screen is expected for your own script
   (**Advanced → Go to \<project\> (unsafe)**).
5. Read the log. It should say `Sales Follow-up CRM`, `Pipeline`, `Follow-ups`, and
   `API key: set`. If it does, run `setupTwentySync`.

Setup adds a `Twenty ID` column to `Pipeline` and a `Twenty Note ID` column to `Follow-ups`, tests
the connection, and installs the 10-minute trigger. It reports the spreadsheet and tabs it chose.
If it throws instead, nothing is scheduled — fix what it names and run it again.

**Why there is no popup for the key:** a standalone project has no spreadsheet attached, so
`SpreadsheetApp.getUi()` and `getActive()` both fail there. Everything reports through the
execution log instead, and the sheet is reached with `openById`.

**Right sheet:** `CONFIG.spreadsheetId` points at `Sales Follow-up CRM` (`<YOUR_SHEET_ID>`) — the one
with Lead IDs, stages and notes. Not `DT 360 DATABSE FINAL` (`<UPSTREAM_SHEET_ID>`), the raw form capture,
which has none of those.

Tabs are matched **by their columns, not their names** — the leads tab is whichever one has
`Lead ID` + `Created` + `Name`. So renaming `Pipeline` will not break the sync, and pointing the
script at a spreadsheet that has no such tab fails loudly instead of silently doing nothing.

### Check it works

Run `syncNewLeadsToTwenty` by hand. **View → Executions** shows a summary line:

```json
{"checked":34,"newRows":34,"processed":34,"peopleCreated":5,"opportunitiesCreated":5,
 "alreadyInTwenty":29,"failed":0,"remaining":0,
 "followupNotes":{"created":1,"alreadyInTwenty":14,"failed":0,"remaining":0}}
```

That is the expected shape of the **first** run: the 29 leads from the bulk migration are adopted
(`alreadyInTwenty`), only the newer ones are created, and the notes already in Twenty are matched
rather than rewritten. Every run after that should say `"nothing new"` until a lead arrives.

Leads are processed 40 per run; `remaining` tells you how many are waiting for the next tick.

Then run `auditTwenty` to confirm the result against Twenty itself:

```
Twenty holds:
  people        34  (34 with a Lead ID)
  opportunities 34
  notes         40
Duplicate people (same Lead ID):        none
Duplicate opportunities (same Lead ID): none
Duplicate notes (same person + title):  none
```

If notes are duplicated, a run happened on a build without the note guard. `removeDuplicateNotes`
previews the cleanup and `removeDuplicateNotesApply` performs it, keeping one copy of each.

## What it does, and deliberately does not do

**Creates**, for each new lead: a Person (name, email, phone, city + 12 custom fields), an
Opportunity linked to them, and Notes from the `Notes` column and any Follow-ups rows. Identical
payloads to the bulk migration — verified row-by-row against all 29 migrated leads.

**Never updates or deletes.** A lead already in Twenty is left alone entirely. This is the whole
reason the sync is safe to leave running: reps own their records in Twenty and the sheet cannot
overwrite their work. The trade-off is that later *sheet* edits — a stage change, a new phone
number — do not reach Twenty. Once a lead is in, Twenty is the system of record.

## How it avoids duplicates

Three independent guards, because a duplicated lead is the expensive failure here:

1. **The `Twenty ID` column.** Written the instant the person is created, then flushed. A run
   that dies halfway resumes rather than re-creating.
2. **A live `leadId` lookup against Twenty** each run. Catches rows whose marker was cleared, and
   the leads already migrated on 2026-09-08.
3. **Email fallback**, for a row whose Lead ID changed.

Plus a script lock, so two triggers can never run at once.

**Notes are deduped separately**, by `personId + note title`, against the notes already in Twenty.
They need their own guard: the 29 leads migrated on 2026-09-08 are *adopted* on the first run
rather than created, but their 39 notes carry no marker in the sheet, so without this every one of
them would be written a second time. The titles this script generates are byte-identical to the
ones `migrate.mjs` wrote, which is what lets them match.

Clearing a row's `Twenty ID` is therefore the supported way to say "this lead is not in Twenty" —
but the API check will still find it by `leadId` and re-link rather than duplicate. To genuinely
re-create a lead, delete it in Twenty first.

## Tuning

Everything adjustable is in `CONFIG` at the top of the file: the target spreadsheet id (blank it
to use the bound sheet instead), tab names, marker column names, how
many rows per run (40 — sized for Apps Script's 6-minute execution cap), trigger interval, and
`syncNotes` if you would rather not carry notes across.

New country in the sheet? Add it to `COUNTRIES`. Twenty rejects a phone whose ISO country and
dialling code disagree, so a country it does not recognise gets a phone with no ISO rather than a
failed record.

## Running it

| Function | When |
| --- | --- |
| `checkSetup` | Diagnostic. Which spreadsheet, which tabs, is the key set. Run it first when anything looks wrong. |
| `auditTwenty` | Read-only. Totals in Twenty, plus any duplicated people, opportunities or notes. |
| `removeDuplicateNotes` | Dry run — counts the duplicate notes a cleanup would delete. |
| `removeDuplicateNotesApply` | Deletes them, keeping one per person + title. Not reversible. |
| `setupTwentySync` | Once, at install. Safe to re-run. |
| `syncNewLeadsToTwenty` | The trigger target. Run by hand to force a sync. |
| `removeTwentySyncTrigger` | Stop the automation. Data on both sides is untouched. |
| `resetTwentySchemaCache` | After changing fields or note relations in Twenty. |

## When something fails

A failed lead is logged and its marker left empty, so the next tick retries it — one bad row
never blocks the rest. **View → Executions** has the log. Common causes:

- **`401`** — the key was revoked. Project Settings → Script Properties → update `TWENTY_API_KEY`.
- **`stage rejected`** — a sheet stage Twenty does not have as an option. The opportunity is
  created without the stage rather than lost. Add the option in Twenty, or run
  `node ../migrate.mjs schema`.
- **Notes fail but people succeed** — the note relation shape changed. Run
  `resetTwentySchemaCache`.
- **`Cannot call SpreadsheetApp.getUi() from this context`** — you are on an older copy of this
  file. The current one uses no UI at all; re-paste it.
- **`No leads tab found`** — `CONFIG.spreadsheetId` points at the wrong sheet, or the tab lost its
  `Lead ID` / `Created` / `Name` headers. The error names the spreadsheet it is attached to and
  lists its tabs; `checkSetup` shows the same in more detail.

To be told about failures instead of finding them later: in Apps Script, **Triggers → ⋮ on the
trigger → notifications**, set to daily or immediate.

## Security note

The key lives in Script Properties, visible to anyone who can edit the sheet's script. It is a
full-access Twenty API key. The separate key in [`../.env`](../.env) — inside OneDrive — is still
worth revoking; make a fresh key for this script rather than reusing that one.
