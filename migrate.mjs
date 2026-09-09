#!/usr/bin/env node
// Migrate the "Sales Follow-up CRM" Google Sheet into Twenty CRM.
//
//   node migrate.mjs preview    Show the mapping offline — no API key needed
//   node migrate.mjs check      Verify credentials and print the target schema
//   node migrate.mjs schema     Create the custom fields this migration needs
//   node migrate.mjs plan       Dry run: show exactly what would be written
//   node migrate.mjs load       Create the records in Twenty
//   node migrate.mjs verify     Compare the sheet against what is now in Twenty
//   node migrate.mjs rollback   Delete everything this migration created
//
// Flags: --limit N   only process the first N leads (use for a trial run)
//        --verbose   log every HTTP call
//
// Config comes from .env in this folder (TWENTY_BASE_URL, TWENTY_API_KEY).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TwentyClient, TwentyError } from './lib/twenty.mjs';
import {
  parseCsv, parseSheetDate, buildPhone, splitName, toNumber, toCurrency,
  stageOptions, simpleOptions, toOptionValue, TEMPERATURES, LEAD_GRADES, LEAD_STAGES,
} from './lib/mapping.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(ROOT, 'state.json');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function loadEnv() {
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const value = m[2].replace(/^["']|["']$/g, '');
      if (!process.env[m[1]]) process.env[m[1]] = value;
    }
  }
  return {
    baseUrl: process.env.TWENTY_BASE_URL || 'https://api.twenty.com',
    apiKey: process.env.TWENTY_API_KEY || '',
  };
}

const args = process.argv.slice(2);
const command = args.find((a) => !a.startsWith('-')) || 'plan';
const flag = (name) => args.includes(`--${name}`);
const flagValue = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const LIMIT = toNumber(flagValue('limit'));
const VERBOSE = flag('verbose');

// ---------------------------------------------------------------------------
// Custom fields this migration adds
// ---------------------------------------------------------------------------

const PERSON_FIELDS = [
  // This Twenty version has no standard `city` on person (only the PDL enrichment
  // address block, which is not ours to write into), so the sheet's City gets its own field.
  { name: 'city',           label: 'City',            type: 'TEXT',      icon: 'IconMapPin',      description: 'City the lead enquired from.' },
  { name: 'country',        label: 'Country',         type: 'TEXT',      icon: 'IconWorld',       description: 'Country the lead is based in. Kept separate from the phone country, which follows the dialling code.' },
  { name: 'leadId',         label: 'Lead ID',         type: 'TEXT',      icon: 'IconHash',        description: 'Lead ID from the follow-up sheet. Used to keep the migration idempotent.' },
  { name: 'sourceTag',      label: 'Source Tag',      type: 'TEXT',      icon: 'IconTag',         description: 'Which form or funnel the lead came from (syllabus-fde, quiz-finder, webinar-ai...).' },
  { name: 'courseInterest', label: 'Course Interest', type: 'TEXT',      icon: 'IconSchool',      description: 'Full course title the lead enquired about.' },
  { name: 'courseCode',     label: 'Course Code',     type: 'TEXT',      icon: 'IconCertificate', description: 'Short course code (PL-300, FDE, CCAO-F).' },
  { name: 'temperature',    label: 'Temperature',     type: 'SELECT',    icon: 'IconTemperature', description: 'Counsellor read on the lead.', options: simpleOptions(TEMPERATURES, ['red', 'orange', 'blue']) },
  { name: 'leadScore',      label: 'Lead Score',      type: 'NUMBER',    icon: 'IconChartBar',    description: 'Numeric score computed by the sheet.' },
  { name: 'leadGrade',      label: 'Lead Grade',      type: 'SELECT',    icon: 'IconAward',       description: 'Grade banding derived from the lead score.', options: simpleOptions(LEAD_GRADES, ['red', 'orange', 'blue']) },
  { name: 'campaign',       label: 'Campaign',        type: 'TEXT',      icon: 'IconSpeakerphone', description: 'Attribution string (source / medium / campaign).' },
  { name: 'ownerEmail',     label: 'Owner Email',     type: 'TEXT',      icon: 'IconUser',        description: 'Counsellor who owns the lead in the sheet.' },
  { name: 'reEnquiries',    label: 'Re-enquiries',    type: 'NUMBER',    icon: 'IconRepeat',      description: 'How many times the lead came back through a form.' },
  { name: 'dripStatus',     label: 'Drip Status',     type: 'TEXT',      icon: 'IconMail',        description: 'State of the automated WhatsApp/email drip.' },
  { name: 'enquiredAt',     label: 'Enquired At',     type: 'DATE_TIME', icon: 'IconCalendar',    description: 'When the lead first enquired (sheet "Created").' },
];

const OPPORTUNITY_FIELDS = [
  { name: 'leadId',      label: 'Lead ID',      type: 'TEXT',      icon: 'IconHash',       description: 'Lead ID from the follow-up sheet.' },
  { name: 'sourceTag',   label: 'Source Tag',   type: 'TEXT',      icon: 'IconTag',        description: 'Which form or funnel the lead came from.' },
  { name: 'nextAction',  label: 'Next Action',  type: 'TEXT',      icon: 'IconArrowRight', description: 'What the counsellor should do next.' },
  { name: 'attempts',    label: 'Attempts',     type: 'NUMBER',    icon: 'IconPhoneCall',  description: 'Contact attempts logged in the sheet.' },
  { name: 'lostReason',  label: 'Lost Reason',  type: 'TEXT',      icon: 'IconThumbDown',  description: 'Why the lead was lost, if it was.' },
  { name: 'ownerEmail',  label: 'Owner Email',  type: 'TEXT',      icon: 'IconUser',       description: 'Counsellor who owns the lead in the sheet.' },
  { name: 'nextFollowUp',label: 'Next Follow-up', type: 'DATE_TIME', icon: 'IconClock',    description: 'When the next follow-up is due.' },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const readState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { leads: {}, notes: [] });
const writeState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + '\n');

function readSheets() {
  const leads = parseCsv(fs.readFileSync(path.join(ROOT, 'data', 'leads.csv'), 'utf8'));
  const followupsPath = path.join(ROOT, 'data', 'followups.csv');
  const followups = fs.existsSync(followupsPath) ? parseCsv(fs.readFileSync(followupsPath, 'utf8')) : [];
  return { leads: LIMIT ? leads.slice(0, LIMIT) : leads, followups };
}

function requireObject(objects, nameSingular) {
  const obj = objects.get(nameSingular);
  if (!obj) {
    throw new Error(
      `Your workspace has no "${nameSingular}" object. Available: ${[...objects.keys()].sort().join(', ')}`,
    );
  }
  return obj;
}

const fieldNames = (obj) => new Set((obj.fields ?? []).map((f) => f.name));
const findField = (obj, name) => (obj.fields ?? []).find((f) => f.name === name);

/**
 * Resolves the foreign-key column a relation writes through. Twenty has moved
 * note links from a plain `personId` to a morph relation `targetPersonId`, so
 * read the join column out of the metadata instead of hardcoding either one.
 */
function joinColumnFor(obj, candidateNames, fallback) {
  for (const name of candidateNames) {
    const field = findField(obj, name);
    const column = field?.settings?.joinColumnName;
    if (column) return column;
  }
  return fallback;
}

function missingFields(obj, specs) {
  const present = fieldNames(obj);
  return specs.filter((s) => !present.has(s.name));
}

// ---------------------------------------------------------------------------
// Record builders
// ---------------------------------------------------------------------------

function buildPerson(row, warnings) {
  const { firstName, lastName } = splitName(row['Name']);
  const email = (row['Email'] ?? '').trim();
  const phone = buildPhone(row, warnings);

  if (!email && !phone) warnings.push(`${row['Lead ID']}: no email and no phone — the record will be hard to action.`);
  if (/^\d+$/.test(String(row['Name'] ?? '').trim())) {
    warnings.push(`${row['Lead ID']}: name "${row['Name']}" is numeric — likely a bad capture, worth fixing in the sheet.`);
  }

  const person = {
    name: { firstName, lastName },
    city: (row['City'] ?? '').trim() || undefined,
    country: (row['Country'] ?? '').trim() || undefined,
    leadId: row['Lead ID'],
    sourceTag: (row['Source Tag'] ?? '').trim() || undefined,
    courseInterest: (row['Course'] ?? '').trim() || undefined,
    courseCode: (row['Course Code'] ?? '').trim() || undefined,
    campaign: (row['Campaign'] ?? '').trim() || undefined,
    ownerEmail: (row['Owner'] ?? '').trim() || undefined,
    dripStatus: (row['Drip'] ?? '').trim() || undefined,
  };

  if (email) person.emails = { primaryEmail: email, additionalEmails: [] };
  if (phone) person.phones = phone;

  const temperature = (row['Temperature'] ?? '').trim();
  if (TEMPERATURES.includes(temperature)) person.temperature = toOptionValue(temperature);

  const grade = (row['Lead Grade'] ?? '').trim().toUpperCase();
  if (LEAD_GRADES.includes(grade)) person.leadGrade = toOptionValue(grade);

  const score = toNumber(row['Lead Score']);
  if (score !== null) person.leadScore = score;

  const reEnquiries = toNumber(row['Re-enquiries']);
  if (reEnquiries !== null) person.reEnquiries = reEnquiries;

  const created = parseSheetDate(row['Created']);
  if (created) person.enquiredAt = created;

  return Object.fromEntries(Object.entries(person).filter(([, v]) => v !== undefined));
}

function buildOpportunity(row, personId, warnings) {
  const stage = (row['Stage'] ?? '').trim();
  if (stage && !LEAD_STAGES.includes(stage)) {
    warnings.push(`${row['Lead ID']}: stage "${stage}" is not one of the sheet's 12 stages — left unset.`);
  }

  const label = (row['Course Code'] || row['Course'] || row['Source Tag'] || 'Enquiry').trim();
  const opp = {
    name: `${(row['Name'] ?? 'Lead').trim()} — ${label}`,
    leadId: row['Lead ID'],
    sourceTag: (row['Source Tag'] ?? '').trim() || undefined,
    nextAction: (row['Next Action'] ?? '').trim() || undefined,
    lostReason: (row['Lost Reason'] ?? '').trim() || undefined,
    ownerEmail: (row['Owner'] ?? '').trim() || undefined,
  };
  if (personId) opp.pointOfContactId = personId;
  if (LEAD_STAGES.includes(stage)) opp.stage = toOptionValue(stage);

  const attempts = toNumber(row['Attempts']);
  if (attempts !== null) opp.attempts = attempts;

  const nextFollowUp = parseSheetDate(row['Next Follow-up']);
  if (nextFollowUp) {
    opp.nextFollowUp = nextFollowUp;
    opp.closeDate = nextFollowUp;
  }

  const amount = toCurrency(row['Amount'] || row['Quoted Fee']);
  if (amount) opp.amount = amount;

  return Object.fromEntries(Object.entries(opp).filter(([, v]) => v !== undefined));
}

/** Note payload, adapting to whichever rich-text field this Twenty version exposes. */
function buildNote(title, markdown, bodyFieldName) {
  const note = { title };
  if (bodyFieldName === 'bodyV2') note.bodyV2 = { markdown, blocknote: null };
  else if (bodyFieldName === 'body') note.body = markdown;
  return note;
}

function notesForLead(row) {
  const out = [];
  const remark = (row['Notes'] ?? '').trim();
  if (remark) {
    out.push({
      leadId: row['Lead ID'],
      title: `Counsellor notes (imported ${row['Lead ID']})`,
      markdown: [
        remark,
        '',
        `_Imported from the Sales Follow-up CRM sheet._`,
        `Enquired: ${row['Created'] || '—'} · Source: ${row['Source Tag'] || '—'} · Stage: ${row['Stage'] || '—'}`,
      ].join('\n'),
    });
  }
  return out;
}

function notesForFollowups(followups, leadIds) {
  return followups
    .filter((f) => leadIds.has(f['Lead ID']))
    .map((f) => ({
      leadId: f['Lead ID'],
      title: `${f['Outcome'] || 'Activity'} — ${f['Logged At'] || ''}`.trim(),
      markdown: [
        `**${f['Outcome'] || 'Activity'}** via ${f['Channel'] || 'unknown'} (${f['Direction'] || '—'})`,
        '',
        f['Remark'] || '_No remark recorded._',
        '',
        `Logged at: ${f['Logged At'] || '—'} · Rep: ${f['Rep'] || '—'} · Source: ${f['Source'] || '—'}`,
      ].join('\n'),
    }));
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Offline: parse the CSVs and show the exact payloads, without touching the API. */
function cmdPreview() {
  const { leads, followups } = readSheets();
  const warnings = [];
  const people = leads.map((row) => ({ row, payload: buildPerson(row, warnings) }));
  const leadIds = new Set(leads.map((l) => l['Lead ID']));
  const noteSpecs = [...leads.flatMap(notesForLead), ...notesForFollowups(followups, leadIds)];

  const byEmail = new Map();
  for (const { row } of people) {
    const email = (row['Email'] ?? '').trim().toLowerCase();
    if (!email) continue;
    if (byEmail.has(email)) warnings.push(`${row['Lead ID']} and ${byEmail.get(email)} share the email ${email}.`);
    else byEmail.set(email, row['Lead ID']);
  }

  console.log('=== Offline preview ======================================\n');
  console.log(`${leads.length} leads → ${people.length} people + ${people.length} opportunities + ${noteSpecs.length} notes\n`);

  const stageCounts = new Map();
  const sourceCounts = new Map();
  for (const { row } of people) {
    stageCounts.set(row['Stage'] || '(blank)', (stageCounts.get(row['Stage'] || '(blank)') ?? 0) + 1);
    sourceCounts.set(row['Source Tag'] || '(blank)', (sourceCounts.get(row['Source Tag'] || '(blank)') ?? 0) + 1);
  }
  console.log('Stages:  ' + [...stageCounts].map(([k, v]) => `${k}=${v}`).join('  '));
  console.log('Sources: ' + [...sourceCounts].map(([k, v]) => `${k}=${v}`).join('  '));

  console.log('\n--- person payload (first lead) ---');
  console.log(JSON.stringify(people[0].payload, null, 2));
  console.log('\n--- opportunity payload (first lead) ---');
  console.log(JSON.stringify(buildOpportunity(people[0].row, '<personId>', []), null, 2));
  console.log('\n--- note payload (first note) ---');
  console.log(JSON.stringify(buildNote(noteSpecs[0].title, noteSpecs[0].markdown, 'bodyV2'), null, 2));

  const notesPerLead = new Map();
  for (const n of noteSpecs) notesPerLead.set(n.leadId, (notesPerLead.get(n.leadId) ?? 0) + 1);
  console.log(`\nNotes attach to ${notesPerLead.size} of ${leads.length} leads.`);

  if (warnings.length) {
    console.log(`\n--- ${warnings.length} data warning(s) ---`);
    for (const w of warnings) console.log(`  ! ${w}`);
  } else {
    console.log('\nNo data warnings.');
  }
}

async function cmdCheck(client) {
  const objects = await client.describeObjects();
  console.log(`Connected to ${client.baseUrl}`);
  console.log(`Workspace exposes ${objects.size} objects.\n`);

  for (const name of ['person', 'opportunity', 'note', 'noteTarget']) {
    const obj = objects.get(name);
    if (!obj) {
      console.log(`  ${name.padEnd(12)} MISSING`);
      continue;
    }
    console.log(`  ${name.padEnd(12)} ${(obj.fields ?? []).length} fields`);
  }

  const person = requireObject(objects, 'person');
  const opportunity = requireObject(objects, 'opportunity');
  const note = requireObject(objects, 'note');

  const missPerson = missingFields(person, PERSON_FIELDS);
  const missOpp = missingFields(opportunity, OPPORTUNITY_FIELDS);
  const bodyField = fieldNames(note).has('bodyV2') ? 'bodyV2' : fieldNames(note).has('body') ? 'body' : null;

  console.log(`\nNote body field: ${bodyField ?? 'NONE FOUND — notes will be title-only'}`);
  console.log(`Custom fields still to create: ${missPerson.length} on person, ${missOpp.length} on opportunity`);
  if (missPerson.length) console.log(`  person       → ${missPerson.map((f) => f.name).join(', ')}`);
  if (missOpp.length) console.log(`  opportunity  → ${missOpp.map((f) => f.name).join(', ')}`);

  const stage = findField(opportunity, 'stage');
  if (stage) {
    const have = new Set((stage.options ?? []).map((o) => o.value));
    const need = stageOptions().filter((o) => !have.has(o.value));
    console.log(`\nOpportunity stage options present: ${[...have].join(', ') || '(none)'}`);
    if (need.length) console.log(`  to add: ${need.map((o) => o.label).join(', ')}`);
  }
  console.log(missPerson.length || missOpp.length ? '\nNext: node migrate.mjs schema' : '\nSchema is ready. Next: node migrate.mjs plan');
}

async function cmdSchema(client) {
  const objects = await client.describeObjects();
  const person = requireObject(objects, 'person');
  const opportunity = requireObject(objects, 'opportunity');

  for (const [obj, specs, label] of [
    [person, PERSON_FIELDS, 'person'],
    [opportunity, OPPORTUNITY_FIELDS, 'opportunity'],
  ]) {
    const missing = missingFields(obj, specs);
    if (!missing.length) {
      console.log(`${label}: all ${specs.length} custom fields already exist.`);
      continue;
    }
    for (const spec of missing) {
      const payload = { objectMetadataId: obj.id, isNullable: true, ...spec };
      try {
        await client.createField(payload);
        console.log(`${label}: created ${spec.name} (${spec.type})`);
      } catch (err) {
        console.error(`${label}: FAILED to create ${spec.name} — ${err.message}`);
      }
    }
  }

  // Widen the built-in opportunity stage select to the sheet's 12 stages.
  const stage = findField(opportunity, 'stage');
  if (!stage) {
    console.log('\nopportunity: no "stage" field found; skipping stage options.');
    return;
  }
  const have = new Map((stage.options ?? []).map((o) => [o.value, o]));
  const wanted = stageOptions();
  const toAdd = wanted.filter((o) => !have.has(o.value));
  if (!toAdd.length) {
    console.log('\nopportunity: stage already covers every sheet stage.');
    return;
  }
  // Keep the workspace's existing options, append ours after them.
  const merged = [
    ...(stage.options ?? []),
    ...toAdd.map((o, i) => ({ ...o, position: (stage.options?.length ?? 0) + i })),
  ];
  try {
    await client.updateField(stage.id, { options: merged });
    console.log(`\nopportunity: added stage options — ${toAdd.map((o) => o.label).join(', ')}`);
  } catch (err) {
    console.error(`\nopportunity: could not extend the stage field (${err.message}).`);
    console.error('  Add these options by hand in Settings → Data model → Opportunity → Stage:');
    console.error(`  ${toAdd.map((o) => o.label).join(', ')}`);
  }
}

async function buildPlan(client) {
  const { leads, followups } = readSheets();
  const objects = await client.describeObjects();
  const person = requireObject(objects, 'person');
  const opportunity = requireObject(objects, 'opportunity');
  const note = objects.get('note');

  const missPerson = missingFields(person, PERSON_FIELDS);
  const missOpp = missingFields(opportunity, OPPORTUNITY_FIELDS);
  const bodyField = note && fieldNames(note).has('bodyV2') ? 'bodyV2' : note && fieldNames(note).has('body') ? 'body' : null;

  const warnings = [];
  const people = leads.map((row) => ({ row, payload: buildPerson(row, warnings) }));
  const leadIds = new Set(leads.map((l) => l['Lead ID']));
  const noteSpecs = [...leads.flatMap(notesForLead), ...notesForFollowups(followups, leadIds)];

  // Duplicate detection on email — Twenty will happily create two of the same person.
  const byEmail = new Map();
  for (const { row } of people) {
    const email = (row['Email'] ?? '').trim().toLowerCase();
    if (!email) continue;
    if (byEmail.has(email)) warnings.push(`${row['Lead ID']} and ${byEmail.get(email)} share the email ${email}.`);
    else byEmail.set(email, row['Lead ID']);
  }

  return { leads, followups, people, noteSpecs, warnings, missPerson, missOpp, bodyField, objects };
}

async function cmdPlan(client) {
  const { leads, followups, people, noteSpecs, warnings, missPerson, missOpp, bodyField } = await buildPlan(client);
  const state = readState();
  const alreadyDone = Object.keys(state.leads).length;

  console.log('=== Migration plan =======================================\n');
  console.log(`Source        ${leads.length} leads, ${followups.length} follow-up entries`);
  console.log(`Target        ${client.baseUrl}`);
  console.log(`Already loaded ${alreadyDone} lead(s) per state.json — those will be skipped\n`);

  console.log(`Will create   ${people.length - alreadyDone} people`);
  console.log(`              ${people.length - alreadyDone} opportunities (one per lead, linked as point of contact)`);
  console.log(`              ${noteSpecs.length} notes${bodyField ? '' : ' (title only — no rich-text field found)'}\n`);

  if (missPerson.length || missOpp.length) {
    console.log('BLOCKED: custom fields are missing. Run `node migrate.mjs schema` first.');
    if (missPerson.length) console.log(`  person      → ${missPerson.map((f) => f.name).join(', ')}`);
    if (missOpp.length) console.log(`  opportunity → ${missOpp.map((f) => f.name).join(', ')}`);
    console.log('');
  }

  console.log('--- Sample record (first lead) ---');
  console.log(JSON.stringify(people[0].payload, null, 2));
  console.log('');
  console.log(JSON.stringify(buildOpportunity(people[0].row, '<personId>', []), null, 2));

  if (warnings.length) {
    console.log(`\n--- ${warnings.length} data warning(s) ---`);
    for (const w of warnings) console.log(`  ! ${w}`);
  } else {
    console.log('\nNo data warnings.');
  }
  console.log('\nNothing was written. Run `node migrate.mjs load` to apply.');
}

async function cmdLoad(client) {
  const { people, noteSpecs, warnings, missPerson, missOpp, bodyField, objects } = await buildPlan(client);
  const noteTarget = objects.get('noteTarget');
  const notePersonKey = noteTarget ? joinColumnFor(noteTarget, ['targetPerson', 'person'], 'personId') : 'personId';
  const noteNoteKey = noteTarget ? joinColumnFor(noteTarget, ['note'], 'noteId') : 'noteId';

  if (missPerson.length || missOpp.length) {
    console.error('Custom fields are missing. Run `node migrate.mjs schema` first.');
    process.exitCode = 1;
    return;
  }

  const state = readState();

  // Re-runs must not duplicate: match on our own leadId field first, email second.
  const existing = await client.listAll('people', { depth: 0 });
  const byLeadId = new Map();
  const byEmail = new Map();
  for (const p of existing) {
    if (p.leadId) byLeadId.set(p.leadId, p.id);
    const email = p.emails?.primaryEmail?.toLowerCase();
    if (email) byEmail.set(email, p.id);
  }
  console.log(`Twenty already holds ${existing.length} people (${byLeadId.size} carry a Lead ID).`);

  // --- People --------------------------------------------------------------
  const toCreate = [];
  for (const { row, payload } of people) {
    const leadId = row['Lead ID'];
    const email = (row['Email'] ?? '').trim().toLowerCase();
    const hit = byLeadId.get(leadId) ?? (email ? byEmail.get(email) : undefined);
    if (hit) {
      state.leads[leadId] = { ...(state.leads[leadId] ?? {}), personId: hit };
      continue;
    }
    toCreate.push({ leadId, payload });
  }

  console.log(`Creating ${toCreate.length} people (${people.length - toCreate.length} already present)...`);
  for (let i = 0; i < toCreate.length; i += 60) {
    const chunk = toCreate.slice(i, i + 60);
    const created = await client.createMany('people', chunk.map((c) => c.payload));
    // The batch endpoint preserves input order; fall back to leadId matching if it ever does not.
    created.forEach((rec, idx) => {
      const leadId = rec.leadId ?? chunk[idx]?.leadId;
      if (!leadId) return;
      state.leads[leadId] = { ...(state.leads[leadId] ?? {}), personId: rec.id };
    });
    writeState(state);
    console.log(`  people ${Math.min(i + 60, toCreate.length)}/${toCreate.length}`);
  }

  // --- Opportunities -------------------------------------------------------
  const existingOpps = await client.listAll('opportunities', { depth: 0 });
  const oppByLeadId = new Map(existingOpps.filter((o) => o.leadId).map((o) => [o.leadId, o.id]));
  for (const [leadId, id] of oppByLeadId) {
    state.leads[leadId] = { ...(state.leads[leadId] ?? {}), opportunityId: id };
  }

  const oppsToCreate = people
    .filter(({ row }) => !state.leads[row['Lead ID']]?.opportunityId)
    .map(({ row }) => ({
      leadId: row['Lead ID'],
      payload: buildOpportunity(row, state.leads[row['Lead ID']]?.personId, []),
    }));

  console.log(`Creating ${oppsToCreate.length} opportunities...`);
  for (let i = 0; i < oppsToCreate.length; i += 60) {
    const chunk = oppsToCreate.slice(i, i + 60);
    let created;
    try {
      created = await client.createMany('opportunities', chunk.map((c) => c.payload));
    } catch (err) {
      // A rejected stage option is the likeliest cause; retry without it so the
      // rest of the record still lands.
      if (err instanceof TwentyError && /stage/i.test(err.message)) {
        console.error(`  stage rejected (${err.message}) — retrying without stage`);
        created = await client.createMany(
          'opportunities',
          chunk.map((c) => {
            const { stage, ...rest } = c.payload;
            return rest;
          }),
        );
      } else throw err;
    }
    created.forEach((rec, idx) => {
      const leadId = rec.leadId ?? chunk[idx]?.leadId;
      if (!leadId) return;
      state.leads[leadId] = { ...(state.leads[leadId] ?? {}), opportunityId: rec.id };
    });
    writeState(state);
    console.log(`  opportunities ${Math.min(i + 60, oppsToCreate.length)}/${oppsToCreate.length}`);
  }

  // --- Notes ---------------------------------------------------------------
  const doneNotes = new Set(state.notes.map((n) => n.key));
  const pending = noteSpecs
    .map((spec) => ({ ...spec, key: `${spec.leadId}::${spec.title}` }))
    .filter((spec) => !doneNotes.has(spec.key));

  console.log(`Creating ${pending.length} notes...`);
  let noteCount = 0;
  for (const spec of pending) {
    const personId = state.leads[spec.leadId]?.personId;
    if (!personId) {
      console.error(`  skipping note for ${spec.leadId} — no person id recorded`);
      continue;
    }
    const created = await client.createOne('notes', buildNote(spec.title, spec.markdown, bodyField));
    await client.createOne('noteTargets', { [noteNoteKey]: created.id, [notePersonKey]: personId });
    state.notes.push({ key: spec.key, noteId: created.id, leadId: spec.leadId });
    if (++noteCount % 10 === 0) {
      writeState(state);
      console.log(`  notes ${noteCount}/${pending.length}`);
    }
  }
  writeState(state);

  console.log(`\nDone. ${Object.keys(state.leads).length} leads mapped, ${state.notes.length} notes attached.`);
  if (warnings.length) {
    console.log(`\n${warnings.length} data warning(s) — these were migrated as-is:`);
    for (const w of warnings) console.log(`  ! ${w}`);
  }
  console.log('\nRun `node migrate.mjs verify` to confirm.');
}

async function cmdVerify(client) {
  const { leads } = readSheets();
  const people = await client.listAll('people', { depth: 0 });
  const opps = await client.listAll('opportunities', { depth: 0 });

  const peopleByLead = new Map(people.filter((p) => p.leadId).map((p) => [p.leadId, p]));
  const oppsByLead = new Map(opps.filter((o) => o.leadId).map((o) => [o.leadId, o]));

  const missingPeople = [];
  const missingOpps = [];
  const mismatched = [];

  for (const row of leads) {
    const leadId = row['Lead ID'];
    const p = peopleByLead.get(leadId);
    if (!p) {
      missingPeople.push(leadId);
    } else {
      const sheetEmail = (row['Email'] ?? '').trim().toLowerCase();
      const crmEmail = (p.emails?.primaryEmail ?? '').toLowerCase();
      if (sheetEmail && sheetEmail !== crmEmail) mismatched.push(`${leadId}: email ${sheetEmail} vs ${crmEmail || '(none)'}`);
      const sheetPhone = String(row['Phone'] ?? '').replace(/\D/g, '');
      const crmPhone = String(p.phones?.primaryPhoneNumber ?? '').replace(/\D/g, '');
      if (sheetPhone && sheetPhone !== crmPhone) mismatched.push(`${leadId}: phone ${sheetPhone} vs ${crmPhone || '(none)'}`);
    }
    if (!oppsByLead.has(leadId)) missingOpps.push(leadId);
  }

  console.log('=== Verification =========================================\n');
  console.log(`Sheet leads              ${leads.length}`);
  console.log(`People in Twenty w/ ID   ${peopleByLead.size}`);
  console.log(`Opportunities w/ ID      ${oppsByLead.size}`);
  console.log(`Notes recorded in state  ${readState().notes.length}\n`);

  if (missingPeople.length) console.log(`MISSING people: ${missingPeople.join(', ')}`);
  if (missingOpps.length) console.log(`MISSING opportunities: ${missingOpps.join(', ')}`);
  if (mismatched.length) {
    console.log(`\n${mismatched.length} field mismatch(es):`);
    for (const m of mismatched) console.log(`  ! ${m}`);
  }
  if (!missingPeople.length && !missingOpps.length && !mismatched.length) {
    console.log('Every lead is present and its email and phone match the sheet.');
  }
}

async function cmdRollback(client) {
  const state = readState();
  const leadIds = Object.keys(state.leads);
  if (!leadIds.length && !state.notes.length) {
    console.log('state.json records nothing to roll back.');
    return;
  }
  if (!flag('yes')) {
    console.log(`This will DELETE ${leadIds.length} people, their opportunities, and ${state.notes.length} notes from`);
    console.log(`${client.baseUrl}.`);
    console.log('\nRe-run with --yes to actually delete.');
    return;
  }

  for (const n of state.notes) {
    try {
      await client.deleteOne('notes', n.noteId);
    } catch (err) {
      console.error(`  note ${n.noteId}: ${err.message}`);
    }
  }
  console.log(`Deleted ${state.notes.length} notes.`);

  for (const leadId of leadIds) {
    const { personId, opportunityId } = state.leads[leadId];
    if (opportunityId) {
      try {
        await client.deleteOne('opportunities', opportunityId);
      } catch (err) {
        console.error(`  opportunity ${leadId}: ${err.message}`);
      }
    }
    if (personId) {
      try {
        await client.deleteOne('people', personId);
      } catch (err) {
        console.error(`  person ${leadId}: ${err.message}`);
      }
    }
  }
  console.log(`Deleted records for ${leadIds.length} leads.`);
  writeState({ leads: {}, notes: [] });
}

// ---------------------------------------------------------------------------

async function main() {
  if (command === 'preview') {
    cmdPreview();
    return;
  }

  const { baseUrl, apiKey } = loadEnv();
  if (!apiKey) {
    console.error('No TWENTY_API_KEY found.\n');
    console.error('Create twenty-migration/.env with:');
    console.error('  TWENTY_BASE_URL=https://api.twenty.com     # or your self-hosted URL');
    console.error('  TWENTY_API_KEY=<key from Settings → APIs & Webhooks>');
    process.exitCode = 1;
    return;
  }
  const client = new TwentyClient({ baseUrl, apiKey, verbose: VERBOSE });

  const commands = { check: cmdCheck, schema: cmdSchema, plan: cmdPlan, load: cmdLoad, verify: cmdVerify, rollback: cmdRollback };
  const fn = commands[command];
  if (!fn) {
    console.error(`Unknown command "${command}". Use: ${Object.keys(commands).join(', ')}`);
    process.exitCode = 1;
    return;
  }
  await fn(client);
}

main().catch((err) => {
  console.error(`\n${err.name === 'TwentyError' ? 'Twenty API error' : 'Error'}: ${err.message}`);
  if (VERBOSE && err.body) console.error(JSON.stringify(err.body, null, 2));
  process.exitCode = 1;
});
