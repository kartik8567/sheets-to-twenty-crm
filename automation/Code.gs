/**
 * Sales Follow-up CRM sheet  ->  Twenty CRM
 * Continuous, one-way, insert-only sync. Runs on Google's servers.
 *
 * Bind this script to the "Sales Follow-up CRM" sheet
 * (<YOUR_SHEET_ID>), then run setupTwentySync()
 * once from the editor. After that a time trigger does the rest.
 *
 * Design (deliberate):
 *   - INSERT ONLY. A lead already in Twenty is never updated, so nothing a rep
 *     edits in Twenty is ever overwritten by the sheet. The sheet owns lead
 *     capture; Twenty owns everything after that. This is what stops the two
 *     systems drifting.
 *   - Idempotent three ways: a "Twenty ID" marker column written back into the
 *     sheet, a live leadId lookup against Twenty, and an email fallback.
 *   - Payloads mirror ../migrate.mjs exactly, so records created here are
 *     indistinguishable from the ones the 2026-09-08 bulk migration created.
 */

var CONFIG = {
  // The Sales Follow-up CRM sheet, opened by id. Set this and the script
  // works standalone as well as bound to the sheet - a standalone project has no
  // "active" spreadsheet and no UI, which is where getActive()/getUi() fail.
  // Leave blank only if this script is bound to the sheet and you want getActive().
  spreadsheetId: '<YOUR_SHEET_ID>',

  // Tab names are only a hint. If they do not match, the tabs are found by their
  // headers instead - so renaming a tab does not break the sync.
  leadsTab: 'Pipeline',
  followupsTab: 'Follow-ups',
  markerColumn: 'Twenty ID',          // added to the leads tab automatically
  noteMarkerColumn: 'Twenty Note ID', // added to the Follow-ups tab automatically
  maxLeadsPerRun: 40,                 // keeps a run inside Apps Script's 6-minute cap
  maxNotesPerRun: 40,
  syncNotes: true,
  triggerMinutes: 10                  // matches the sheet's own sync_minutes
};

// ===========================================================================
// Entry points - the only functions you run by hand
// ===========================================================================

/**
 * Run once. Adds the marker columns, verifies the connection, and installs the
 * recurring trigger.
 *
 * Set TWENTY_API_KEY in Project Settings -> Script Properties first. There is no
 * prompt on purpose: a standalone project has no spreadsheet UI to prompt from,
 * and everything here is reported through the execution log instead.
 */
function setupTwentySync() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('TWENTY_BASE_URL')) {
    props.setProperty('TWENTY_BASE_URL', 'https://api.twenty.com');
  }
  if (!props.getProperty('TWENTY_API_KEY')) {
    throw new Error(
      'TWENTY_API_KEY is not set. Apps Script -> Project Settings (gear) -> Script Properties ' +
      '-> Add script property: TWENTY_API_KEY = <your Twenty API key>. Then run setupTwentySync again.');
  }

  var leads = leadsSheet_();                                   // throws with the tab list if wrong
  var followups = CONFIG.syncNotes ? followupsSheet_() : null;
  ensureMarkerColumn_(leads, CONFIG.markerColumn);
  if (followups) ensureMarkerColumn_(followups, CONFIG.noteMarkerColumn);

  twentyRequest_('GET', '/rest/people?limit=1');               // throws if the key is bad

  removeTwentySyncTrigger();
  ScriptApp.newTrigger('syncNewLeadsToTwenty')
    .timeBased()
    .everyMinutes(CONFIG.triggerMinutes)
    .create();

  var report = [
    'Twenty sync is live.',
    'Spreadsheet: ' + spreadsheet_().getName(),
    'Leads tab: ' + leads.getName(),
    'Follow-ups tab: ' + (followups ? followups.getName() : 'none'),
    'Twenty: ' + props.getProperty('TWENTY_BASE_URL'),
    'Runs every ' + CONFIG.triggerMinutes + ' minutes.',
    'New leads now reach Twenty on their own; existing leads are never overwritten.'
  ].join('\n');
  Logger.log(report);
  return report;
}

/** The trigger target. Also safe to run by hand at any time. */
function syncNewLeadsToTwenty() {
  var lock = LockService.getScriptLock();
  // Never let two runs overlap - that is the one way this could double-create.
  if (!lock.tryLock(5000)) {
    Logger.log('Another sync is already running. Skipping this tick.');
    return;
  }
  try {
    var summary = pushNewLeads_();
    if (CONFIG.syncNotes) summary.followupNotes = pushNewFollowups_();
    Logger.log(JSON.stringify(summary));
    return summary;
  } finally {
    lock.releaseLock();
  }
}

/** Stops the automation. The sheet and Twenty both keep their data. */
function removeTwentySyncTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'syncNewLeadsToTwenty') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

/**
 * Diagnostic. Writes to the log which spreadsheet this script is attached to,
 * every tab in it, and which tabs the sync picked. Run this first if setup
 * complains it cannot find a tab.
 */
function checkSetup() {
  var ss = spreadsheet_();
  var lines = ['Spreadsheet: ' + ss.getName(), 'ID: ' + ss.getId(), 'Tabs:'];

  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    lines.push('  - "' + sheets[i].getName() + '"  [' + headersOf_(sheets[i]).slice(0, 6).join(' | ') + ' ...]');
  }

  try {
    lines.push('Leads tab resolved to: "' + leadsSheet_().getName() + '"');
  } catch (err) {
    lines.push('Leads tab: NOT FOUND - ' + err.message);
  }
  var fu = followupsSheet_();
  lines.push('Follow-ups tab resolved to: ' + (fu ? '"' + fu.getName() + '"' : 'none (notes from follow-ups will be skipped)'));

  var key = PropertiesService.getScriptProperties().getProperty('TWENTY_API_KEY');
  lines.push('API key: ' + (key ? 'set (' + key.length + ' chars)' : 'NOT set'));

  Logger.log(lines.join('\n'));
  return lines.join('\n');
}

/**
 * Read-only audit of what is actually in Twenty: totals, and anything duplicated.
 * Nothing is written. Run it after the first sync to confirm the result, or any
 * time you suspect a run went wrong.
 */
function auditTwenty() {
  var schema = getSchema_();
  var people = listAll_('people');
  var opps = listAll_('opportunities');
  var notes = listAll_('notes');
  var targets = listAll_('noteTargets');

  var titleById = {};
  for (var n = 0; n < notes.length; n++) titleById[notes[n].id] = notes[n].title;

  var labelById = {};
  var peopleByLead = {};
  for (var p = 0; p < people.length; p++) {
    var rec = people[p];
    var label = rec.leadId || ((rec.name && rec.name.firstName) || rec.id);
    labelById[rec.id] = label;
    if (rec.leadId) (peopleByLead[rec.leadId] = peopleByLead[rec.leadId] || []).push(rec.id);
  }

  var oppsByLead = {};
  for (var o = 0; o < opps.length; o++) {
    if (opps[o].leadId) (oppsByLead[opps[o].leadId] = oppsByLead[opps[o].leadId] || []).push(opps[o].id);
  }

  // person + title -> every note id carrying it. More than one means a duplicate.
  var byKey = {};
  for (var t = 0; t < targets.length; t++) {
    var pid = targets[t][schema.personKey];
    var nid = targets[t][schema.noteKey];
    if (!pid || titleById[nid] === undefined) continue;
    var key = pid + '::' + titleById[nid];
    (byKey[key] = byKey[key] || []).push(nid);
  }

  var dupNotes = [], extraNoteCount = 0;
  for (var k in byKey) {
    if (byKey[k].length > 1) {
      var pidPart = k.split('::')[0];
      dupNotes.push((labelById[pidPart] || pidPart) + ' x' + byKey[k].length + ' "' + k.split('::').slice(1).join('::') + '"');
      extraNoteCount += byKey[k].length - 1;
    }
  }

  var dupPeople = [], dupOpps = [];
  for (var lid in peopleByLead) if (peopleByLead[lid].length > 1) dupPeople.push(lid + ' x' + peopleByLead[lid].length);
  for (var lid2 in oppsByLead) if (oppsByLead[lid2].length > 1) dupOpps.push(lid2 + ' x' + oppsByLead[lid2].length);

  var lines = [
    'Twenty holds:',
    '  people        ' + people.length + '  (' + Object.keys(peopleByLead).length + ' with a Lead ID)',
    '  opportunities ' + opps.length,
    '  notes         ' + notes.length,
    '',
    'Duplicate people (same Lead ID):        ' + (dupPeople.length ? dupPeople.join(', ') : 'none'),
    'Duplicate opportunities (same Lead ID): ' + (dupOpps.length ? dupOpps.join(', ') : 'none'),
    'Duplicate notes (same person + title):  ' + (dupNotes.length ? dupNotes.length + ' titles, ' + extraNoteCount + ' extra copies' : 'none')
  ];
  for (var d = 0; d < Math.min(dupNotes.length, 20); d++) lines.push('    - ' + dupNotes[d]);
  if (dupNotes.length > 20) lines.push('    ... and ' + (dupNotes.length - 20) + ' more');
  if (extraNoteCount) lines.push('', 'Run removeDuplicateNotes() to preview a cleanup.');

  Logger.log(lines.join('\n'));
  return lines.join('\n');
}

/** Dry run: lists the duplicate notes that removeDuplicateNotesApply would delete. */
function removeDuplicateNotes() {
  return pruneDuplicateNotes_(false);
}

/** Deletes the extra copies, keeping one note per person+title. Not reversible. */
function removeDuplicateNotesApply() {
  return pruneDuplicateNotes_(true);
}

function pruneDuplicateNotes_(apply) {
  var schema = getSchema_();
  var notes = listAll_('notes');
  var targets = listAll_('noteTargets');

  var titleById = {};
  for (var n = 0; n < notes.length; n++) titleById[notes[n].id] = notes[n].title;

  var byKey = {};
  for (var t = 0; t < targets.length; t++) {
    var pid = targets[t][schema.personKey];
    var nid = targets[t][schema.noteKey];
    if (!pid || titleById[nid] === undefined) continue;
    (byKey[pid + '::' + titleById[nid]] = byKey[pid + '::' + titleById[nid]] || []).push(nid);
  }

  var doomed = [];
  for (var k in byKey) {
    var ids = byKey[k];
    if (ids.length < 2) continue;
    ids.sort();                       // stable: keep the first, drop the rest
    for (var i = 1; i < ids.length; i++) doomed.push(ids[i]);
  }

  if (!doomed.length) {
    Logger.log('No duplicate notes.');
    return 'No duplicate notes.';
  }
  if (!apply) {
    var msg = doomed.length + ' duplicate note(s) would be deleted. Run removeDuplicateNotesApply() to do it.';
    Logger.log(msg);
    return msg;
  }

  var deleted = 0, failed = 0;
  for (var d = 0; d < doomed.length; d++) {
    try {
      twentyRequest_('DELETE', '/rest/notes/' + doomed[d]);
      deleted++;
    } catch (err) {
      failed++;
      Logger.log('Could not delete note ' + doomed[d] + ': ' + err.message);
    }
  }
  NOTE_KEY_CACHE = null;
  var out = 'Deleted ' + deleted + ' duplicate note(s), ' + failed + ' failed.';
  Logger.log(out);
  return out;
}

/** Clears the cached Twenty schema shape. Run after changing fields in Twenty. */
function resetTwentySchemaCache() {
  PropertiesService.getScriptProperties().deleteProperty('TWENTY_SCHEMA');
  Logger.log('Schema cache cleared.');
}

// ===========================================================================
// The sync
// ===========================================================================

function pushNewLeads_() {
  var sheet = leadsSheet_();
  var markerCol = ensureMarkerColumn_(sheet, CONFIG.markerColumn);
  var table = readTable_(sheet);

  // Candidates: has a Lead ID, has no marker yet.
  var candidates = [];
  for (var i = 0; i < table.rows.length; i++) {
    var row = table.rows[i];
    if (!String(row['Lead ID'] || '').trim()) continue;
    if (String(row[CONFIG.markerColumn] || '').trim()) continue;
    candidates.push({ row: row, sheetRow: table.firstDataRow + i });
  }
  if (!candidates.length) {
    return { checked: table.rows.length, created: 0, note: 'nothing new' };
  }

  // Safety net: ask Twenty what it already holds, so a cleared marker column or
  // a row added before this script existed still cannot produce a duplicate.
  var people = listAll_('people');
  var byLeadId = {}, byEmail = {};
  for (var p = 0; p < people.length; p++) {
    var rec = people[p];
    if (rec.leadId) byLeadId[rec.leadId] = rec.id;
    var mail = rec.emails && rec.emails.primaryEmail;
    if (mail) byEmail[String(mail).toLowerCase()] = rec.id;
  }
  var opps = listAll_('opportunities');
  var oppByLeadId = {};
  for (var o = 0; o < opps.length; o++) {
    if (opps[o].leadId) oppByLeadId[opps[o].leadId] = opps[o].id;
  }

  var batch = candidates.slice(0, CONFIG.maxLeadsPerRun);
  var createdPeople = 0, createdOpps = 0, adopted = 0, failed = 0;

  for (var b = 0; b < batch.length; b++) {
    var item = batch[b];
    var lead = item.row;
    var leadId = String(lead['Lead ID']).trim();
    var email = String(lead['Email'] || '').trim().toLowerCase();

    try {
      var personId = byLeadId[leadId] || (email ? byEmail[email] : null);

      if (personId) {
        adopted++; // already in Twenty - record the link, never overwrite it
      } else {
        personId = unwrap_(twentyRequest_('POST', '/rest/people', buildPerson_(lead))).id;
        createdPeople++;
      }

      // Write the marker the moment we have an id. If the run dies after this
      // point, the next run resumes instead of re-creating the person.
      sheet.getRange(item.sheetRow, markerCol).setValue(personId);
      SpreadsheetApp.flush();

      if (!oppByLeadId[leadId]) {
        createOpportunity_(lead, personId);
        createdOpps++;
      }

      var leadNote = noteForLead_(lead);
      if (leadNote) attachNoteOnce_(leadNote.title, leadNote.markdown, personId);

    } catch (err) {
      failed++;
      Logger.log('Lead ' + leadId + ' failed: ' + err.message);
      // Marker stays empty, so the next run retries this row.
    }
  }

  return {
    checked: table.rows.length,
    newRows: candidates.length,
    processed: batch.length,
    peopleCreated: createdPeople,
    opportunitiesCreated: createdOpps,
    alreadyInTwenty: adopted,
    failed: failed,
    remaining: Math.max(0, candidates.length - batch.length)
  };
}

function pushNewFollowups_() {
  var sheet = followupsSheet_();
  if (!sheet) return { skipped: 'no follow-ups tab' };

  var markerCol = ensureMarkerColumn_(sheet, CONFIG.noteMarkerColumn);
  var table = readTable_(sheet);

  // A follow-up can only become a note once its lead exists in Twenty, so read
  // the leads tab markers rather than calling the API again.
  var leadTable = readTable_(leadsSheet_());
  var personByLead = {};
  for (var l = 0; l < leadTable.rows.length; l++) {
    var lr = leadTable.rows[l];
    var id = String(lr[CONFIG.markerColumn] || '').trim();
    if (id) personByLead[String(lr['Lead ID']).trim()] = id;
  }

  var pending = [];
  for (var i = 0; i < table.rows.length; i++) {
    var row = table.rows[i];
    if (String(row[CONFIG.noteMarkerColumn] || '').trim()) continue;
    var lid = String(row['Lead ID'] || '').trim();
    if (!lid || !personByLead[lid]) continue; // lead not in Twenty yet - next run
    pending.push({ row: row, sheetRow: table.firstDataRow + i, personId: personByLead[lid] });
  }
  if (!pending.length) return { created: 0 };

  var batch = pending.slice(0, CONFIG.maxNotesPerRun);
  var made = 0, alreadyThere = 0, failed = 0;
  for (var b = 0; b < batch.length; b++) {
    var f = batch[b];
    try {
      var spec = noteForFollowup_(f.row);
      var known = existingNoteKeys_()[f.personId + '::' + spec.title];
      var noteId = attachNoteOnce_(spec.title, spec.markdown, f.personId);
      if (known) alreadyThere++; else made++;
      // Mark the row either way - a note the bulk migration already made is done.
      sheet.getRange(f.sheetRow, markerCol).setValue(noteId);
      SpreadsheetApp.flush();
    } catch (err) {
      failed++;
      Logger.log('Follow-up row ' + f.sheetRow + ' failed: ' + err.message);
    }
  }
  return {
    created: made,
    alreadyInTwenty: alreadyThere,
    failed: failed,
    remaining: Math.max(0, pending.length - batch.length)
  };
}

function createOpportunity_(lead, personId) {
  var payload = buildOpportunity_(lead, personId);
  try {
    return unwrap_(twentyRequest_('POST', '/rest/opportunities', payload));
  } catch (err) {
    // A stage option Twenty does not know is the likeliest rejection. Drop it
    // and keep the rest of the record rather than losing the opportunity.
    if (/stage/i.test(err.message) && payload.stage) {
      Logger.log('Stage "' + payload.stage + '" rejected - creating without it.');
      delete payload.stage;
      return unwrap_(twentyRequest_('POST', '/rest/opportunities', payload));
    }
    throw err;
  }
}

/**
 * Notes already in Twenty, keyed "<personId>::<title>" -> noteId.
 *
 * Without this, the first run would re-create every note the 2026-09-08 bulk
 * migration already made: those leads are adopted rather than created, but their
 * notes carry no marker in the sheet, so they would look new. Titles here are
 * byte-identical to the ones migrate.mjs wrote, which is what makes the match
 * work. Computed at most once per execution.
 */
var NOTE_KEY_CACHE = null;
function existingNoteKeys_() {
  if (NOTE_KEY_CACHE) return NOTE_KEY_CACHE;

  var schema = getSchema_();
  var titleById = {};
  var notes = listAll_('notes');
  for (var n = 0; n < notes.length; n++) titleById[notes[n].id] = notes[n].title;

  var keys = {};
  var targets = listAll_('noteTargets');
  for (var t = 0; t < targets.length; t++) {
    var personId = targets[t][schema.personKey];
    var noteId = targets[t][schema.noteKey];
    if (personId && titleById[noteId] !== undefined) {
      keys[personId + '::' + titleById[noteId]] = noteId;
    }
  }
  NOTE_KEY_CACHE = keys;
  return keys;
}

/** Creates a note only if that person does not already carry one with this title. */
function attachNoteOnce_(title, markdown, personId) {
  var keys = existingNoteKeys_();
  var key = personId + '::' + title;
  if (keys[key]) return keys[key];
  var noteId = attachNote_(title, markdown, personId);
  keys[key] = noteId;
  return noteId;
}

/** Creates a note and links it to the person, adapting to this Twenty version. */
function attachNote_(title, markdown, personId) {
  var schema = getSchema_();
  var note = { title: title };
  if (schema.bodyField === 'bodyV2') note.bodyV2 = { markdown: markdown, blocknote: null };
  else note.body = markdown;

  var created = unwrap_(twentyRequest_('POST', '/rest/notes', note));
  var link = {};
  link[schema.noteKey] = created.id;
  link[schema.personKey] = personId;
  twentyRequest_('POST', '/rest/noteTargets', link);
  return created.id;
}

// ===========================================================================
// Record builders - ported from ../lib/mapping.mjs and ../migrate.mjs
// ===========================================================================

function buildPerson_(row) {
  var name = splitName_(row['Name']);
  var person = {
    name: { firstName: name.firstName, lastName: name.lastName },
    leadId: String(row['Lead ID']).trim()
  };

  putText_(person, 'city', row['City']);
  putText_(person, 'country', row['Country']);
  putText_(person, 'sourceTag', row['Source Tag']);
  putText_(person, 'courseInterest', row['Course']);
  putText_(person, 'courseCode', row['Course Code']);
  putText_(person, 'campaign', row['Campaign']);
  putText_(person, 'ownerEmail', row['Owner']);
  putText_(person, 'dripStatus', row['Drip']);

  var email = String(row['Email'] || '').trim();
  if (email) person.emails = { primaryEmail: email, additionalEmails: [] };

  var phone = buildPhone_(row);
  if (phone) person.phones = phone;

  var temperature = String(row['Temperature'] || '').trim();
  if (TEMPERATURES.indexOf(temperature) !== -1) person.temperature = toOptionValue_(temperature);

  var grade = String(row['Lead Grade'] || '').trim().toUpperCase();
  if (LEAD_GRADES.indexOf(grade) !== -1) person.leadGrade = toOptionValue_(grade);

  var score = toNumber_(row['Lead Score']);
  if (score !== null) person.leadScore = score;

  var re = toNumber_(row['Re-enquiries']);
  if (re !== null) person.reEnquiries = re;

  var created = toIsoIst_(row['Created']);
  if (created) person.enquiredAt = created;

  return person;
}

function buildOpportunity_(row, personId) {
  var stage = String(row['Stage'] || '').trim();
  var label = String(row['Course Code'] || row['Course'] || row['Source Tag'] || 'Enquiry').trim();
  var opp = {
    name: String(row['Name'] || 'Lead').trim() + ' — ' + label,
    leadId: String(row['Lead ID']).trim()
  };

  putText_(opp, 'sourceTag', row['Source Tag']);
  putText_(opp, 'nextAction', row['Next Action']);
  putText_(opp, 'lostReason', row['Lost Reason']);
  putText_(opp, 'ownerEmail', row['Owner']);

  if (personId) opp.pointOfContactId = personId;
  if (LEAD_STAGES.indexOf(stage) !== -1) opp.stage = toOptionValue_(stage);

  var attempts = toNumber_(row['Attempts']);
  if (attempts !== null) opp.attempts = attempts;

  var next = toIsoIst_(row['Next Follow-up']);
  if (next) { opp.nextFollowUp = next; opp.closeDate = next; }

  var amount = toCurrency_(row['Amount'] || row['Quoted Fee']);
  if (amount) opp.amount = amount;

  return opp;
}

function noteForLead_(row) {
  var remark = String(row['Notes'] || '').trim();
  if (!remark) return null;
  return {
    title: 'Counsellor notes (imported ' + String(row['Lead ID']).trim() + ')',
    markdown: [
      remark,
      '',
      '_Synced from the Sales Follow-up CRM sheet._',
      'Enquired: ' + (displayValue_(row['Created']) || '—') +
        ' · Source: ' + (displayValue_(row['Source Tag']) || '—') +
        ' · Stage: ' + (displayValue_(row['Stage']) || '—')
    ].join('\n')
  };
}

function noteForFollowup_(f) {
  var outcome = displayValue_(f['Outcome']) || 'Activity';
  var loggedAt = displayValue_(f['Logged At']);
  return {
    title: (outcome + ' — ' + loggedAt).trim(),
    markdown: [
      '**' + outcome + '** via ' + (displayValue_(f['Channel']) || 'unknown') +
        ' (' + (displayValue_(f['Direction']) || '—') + ')',
      '',
      displayValue_(f['Remark']) || '_No remark recorded._',
      '',
      'Logged at: ' + (loggedAt || '—') +
        ' · Rep: ' + (displayValue_(f['Rep']) || '—') +
        ' · Source: ' + (displayValue_(f['Source']) || '—')
    ].join('\n')
  };
}

// ---- value coercion -------------------------------------------------------

var LEAD_STAGES = ['New', 'Attempting', 'Connected', 'Interested', 'Demo Scheduled',
  'Demo Done', 'Negotiation', 'Payment Link Sent', 'Enrolled', 'Follow-up Later',
  'Not Interested', 'Junk'];
var TEMPERATURES = ['Hot', 'Warm', 'Cold'];
var LEAD_GRADES = ['HOT', 'WARM', 'COLD'];

// ISO 3166-1 alpha-2 + E.164 calling code. Extend as new countries appear
// rather than guessing at runtime.
var COUNTRIES = {
  'india': { iso: 'IN', calling: '+91' },
  'united states': { iso: 'US', calling: '+1' },
  'zimbabwe': { iso: 'ZW', calling: '+263' },
  'morocco': { iso: 'MA', calling: '+212' },
  'algeria': { iso: 'DZ', calling: '+213' },
  'australia': { iso: 'AU', calling: '+61' },
  'nigeria': { iso: 'NG', calling: '+234' }
};

function callingToIso_() {
  var map = {};
  for (var k in COUNTRIES) {
    if (!map[COUNTRIES[k].calling]) map[COUNTRIES[k].calling] = COUNTRIES[k].iso;
  }
  return map;
}

/**
 * Twenty rejects a phone whose ISO country and dialling code disagree, so the
 * phone's ISO is derived from its own dialling code. Where the lead lives is
 * kept separately on the `country` field.
 */
function buildPhone_(row) {
  var number = String(row['Phone'] == null ? '' : row['Phone']).replace(/[^\d]/g, '');
  if (!number) return null;

  var known = COUNTRIES[String(row['Country'] || '').trim().toLowerCase()];
  var sheetCalling = String(row['Country Code'] == null ? '' : row['Country Code']).replace(/[^\d]/g, '');
  var calling = sheetCalling ? '+' + sheetCalling : (known ? known.calling : '');
  var iso = calling ? (callingToIso_()[calling] || '') : (known ? known.iso : '');

  return {
    primaryPhoneNumber: number,
    primaryPhoneCallingCode: calling,
    primaryPhoneCountryCode: iso,
    additionalPhones: []
  };
}

function splitName_(fullName) {
  var clean = String(fullName == null ? '' : fullName).trim().replace(/\s+/g, ' ');
  if (!clean) return { firstName: '', lastName: '' };
  var parts = clean.split(' ');
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

/** Twenty SELECT option values must be UPPER_SNAKE_CASE. */
function toOptionValue_(label) {
  return String(label).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function toNumber_(value) {
  if (value === '' || value === null || value === undefined) return null;
  if (typeof value === 'number') return isFinite(value) ? value : null;
  var raw = String(value).replace(/[^\d.-]/g, '');
  if (!raw) return null;
  var n = Number(raw);
  return isFinite(n) ? n : null;
}

/** Twenty CURRENCY composite: amountMicros = units x 1,000,000. */
function toCurrency_(value) {
  var n = toNumber_(value);
  if (n === null || n === 0) return null;
  return { amountMicros: Math.round(n * 1000000), currencyCode: 'INR' };
}

var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
               jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * Sheet time is IST wall-clock. Emits an ISO string with an explicit +05:30
 * offset so Twenty stores the instant the team meant.
 *
 * Unlike the CSV path in ../lib/mapping.mjs, getValues() hands back real Date
 * objects for date-formatted cells, so both shapes are handled here.
 */
function toIsoIst_(value) {
  if (value === '' || value === null || value === undefined) return null;

  if (Object.prototype.toString.call(value) === '[object Date]') {
    if (isNaN(value.getTime())) return null;
    return Utilities.formatDate(value, 'Asia/Kolkata', "yyyy-MM-dd'T'HH:mm:ss") + '+05:30';
  }

  var raw = String(value).trim();
  if (!raw) return null;
  var y, mo, d, h = 0, mi = 0, s = 0;

  var m = raw.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    d = +m[1]; mo = MONTHS[m[2].toLowerCase()]; y = +m[3];
    h = +(m[4] || 0); mi = +(m[5] || 0); s = +(m[6] || 0);
  } else {
    m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (!m) return null;
    mo = +m[1]; d = +m[2]; y = +m[3];
    h = +(m[4] || 0); mi = +(m[5] || 0); s = +(m[6] || 0);
  }
  if (!mo || !d || !y) return null;

  var p = function (n) { return String(n).length < 2 ? '0' + n : String(n); };
  return y + '-' + p(mo) + '-' + p(d) + 'T' + p(h) + ':' + p(mi) + ':' + p(s) + '+05:30';
}

/** Human-readable form of a cell, for note bodies. */
function displayValue_(value) {
  if (value === null || value === undefined) return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return Utilities.formatDate(value, 'Asia/Kolkata', 'dd-MMM-yyyy HH:mm');
  }
  return String(value).trim();
}

function putText_(target, key, value) {
  var text = String(value == null ? '' : value).trim();
  if (text) target[key] = text;
}

// ===========================================================================
// Twenty API
// ===========================================================================

function twentyRequest_(method, path, body) {
  var props = PropertiesService.getScriptProperties();
  var baseUrl = (props.getProperty('TWENTY_BASE_URL') || 'https://api.twenty.com').replace(/\/+$/, '');
  var apiKey = props.getProperty('TWENTY_API_KEY');
  if (!apiKey) throw new Error('TWENTY_API_KEY is not set. Run setupTwentySync().');

  var options = {
    method: method.toLowerCase(),
    headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
    contentType: 'application/json',
    muteHttpExceptions: true
  };
  if (body !== undefined) options.payload = JSON.stringify(body);

  for (var attempt = 0; attempt < 5; attempt++) {
    // Twenty allows 100 requests/minute. Space every call to stay under it.
    Utilities.sleep(700);
    var res = UrlFetchApp.fetch(baseUrl + path, options);
    var code = res.getResponseCode();
    var text = res.getContentText();

    // 429 = rate limited, 5xx = transient. Back off and retry.
    if ((code === 429 || code >= 500) && attempt < 4) {
      Utilities.sleep(1500 * Math.pow(2, attempt));
      continue;
    }

    var parsed = null;
    if (text) { try { parsed = JSON.parse(text); } catch (e) { parsed = text; } }

    if (code < 200 || code >= 300) {
      var detail;
      if (parsed && typeof parsed === 'object') {
        detail = (parsed.messages && parsed.messages.join('; ')) ||
                 parsed.message || parsed.error || JSON.stringify(parsed);
      } else {
        detail = String(parsed).slice(0, 300);
      }
      throw new Error(code + ' on ' + method + ' ' + path + ': ' + detail);
    }
    return parsed;
  }
  throw new Error('Gave up on ' + method + ' ' + path + ' after 5 attempts.');
}

/** Twenty wraps payloads as { data: { <operation>: <value> } }. Unwrap to <value>. */
function unwrap_(response) {
  var data = (response && response.data !== undefined) ? response.data : response;
  if (data && typeof data === 'object' && !(data instanceof Array)) {
    var keys = Object.keys(data);
    if (keys.length === 1) return data[keys[0]];
  }
  return data;
}

/** Every record of an object type, following cursor pagination. */
function listAll_(pluralPath) {
  var out = [];
  var query = '/rest/' + pluralPath + '?limit=60&depth=0';
  for (var page = 0; page < 200; page++) {
    var res = twentyRequest_('GET', query);
    var records = unwrap_(res) || [];
    for (var i = 0; i < records.length; i++) out.push(records[i]);
    var info = res && (res.pageInfo || (res.data && res.data.pageInfo));
    if (!info || !info.hasNextPage || !info.endCursor) break;
    query = '/rest/' + pluralPath + '?limit=60&depth=0&starting_after=' + encodeURIComponent(info.endCursor);
  }
  return out;
}

/**
 * Which rich-text field notes use, and which join columns link a note to a
 * person. Twenty has moved notes from a plain `personId` to the morph relation
 * `targetPersonId`, so this is read from metadata rather than hardcoded.
 * Cached, because it only changes when the workspace schema does.
 */
function getSchema_() {
  var props = PropertiesService.getScriptProperties();
  var cached = props.getProperty('TWENTY_SCHEMA');
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }

  var objects = {};
  var path = '/rest/metadata/objects?limit=60';
  for (var page = 0; page < 20; page++) {
    var res = twentyRequest_('GET', path);
    var list = unwrap_(res) || [];
    for (var i = 0; i < list.length; i++) objects[list[i].nameSingular] = list[i];
    var info = res && (res.pageInfo || (res.data && res.data.pageInfo));
    if (!info || !info.hasNextPage || !info.endCursor) break;
    path = '/rest/metadata/objects?limit=60&starting_after=' + encodeURIComponent(info.endCursor);
  }

  var noteFields = (objects['note'] && objects['note'].fields) || [];
  var hasBodyV2 = false;
  for (var f = 0; f < noteFields.length; f++) {
    if (noteFields[f].name === 'bodyV2') hasBodyV2 = true;
  }

  var schema = {
    bodyField: hasBodyV2 ? 'bodyV2' : 'body',
    personKey: joinColumn_(objects['noteTarget'], ['targetPerson', 'person'], 'personId'),
    noteKey: joinColumn_(objects['noteTarget'], ['note'], 'noteId')
  };
  props.setProperty('TWENTY_SCHEMA', JSON.stringify(schema));
  return schema;
}

function joinColumn_(obj, candidates, fallback) {
  var fields = (obj && obj.fields) || [];
  for (var c = 0; c < candidates.length; c++) {
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].name === candidates[c] &&
          fields[i].settings && fields[i].settings.joinColumnName) {
        return fields[i].settings.joinColumnName;
      }
    }
  }
  return fallback;
}

// ===========================================================================
// Sheet helpers
// ===========================================================================

/**
 * The spreadsheet to sync. Opened by id when CONFIG.spreadsheetId is set, so the
 * script runs in a standalone project too; falls back to the bound spreadsheet.
 */
function spreadsheet_() {
  if (CONFIG.spreadsheetId) return SpreadsheetApp.openById(CONFIG.spreadsheetId);
  var active = SpreadsheetApp.getActive();
  if (!active) {
    throw new Error(
      'This script is not bound to a spreadsheet and CONFIG.spreadsheetId is blank. ' +
      'Set CONFIG.spreadsheetId to the CRM sheet id.');
  }
  return active;
}

function getSheet_(name) {
  return spreadsheet_().getSheetByName(name);
}

function mustGetSheet_(name) {
  var sheet = getSheet_(name);
  if (!sheet) throw new Error('No "' + name + '" tab in this spreadsheet.');
  return sheet;
}

/** Header row of a tab, trimmed. */
function headersOf_(sheet) {
  if (sheet.getLastColumn() < 1 || sheet.getLastRow() < 1) return [];
  var raw = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var out = [];
  for (var i = 0; i < raw.length; i++) out.push(String(raw[i]).trim());
  return out;
}

/**
 * Finds a tab by the columns it carries rather than by its name, so the sync
 * survives a renamed tab. CONFIG's name is tried first as a fast path.
 */
function findTabByHeaders_(preferredName, required, label) {
  var wanted = function (sheet) {
    var headers = headersOf_(sheet);
    for (var i = 0; i < required.length; i++) {
      if (headers.indexOf(required[i]) === -1) return false;
    }
    return true;
  };

  var named = getSheet_(preferredName);
  if (named && wanted(named)) return named;

  var sheets = spreadsheet_().getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (wanted(sheets[i])) return sheets[i];
  }

  var names = [];
  for (var s = 0; s < sheets.length; s++) names.push('"' + sheets[s].getName() + '"');
  throw new Error(
    'No ' + label + ' tab found. Looked for a tab with the columns ' +
    required.join(', ') + '. This spreadsheet ("' + spreadsheet_().getName() +
    '") has: ' + names.join(', ') + '. Run checkSetup() for details.');
}

/** The tab holding one row per lead - "Pipeline" in the CRM sheet. */
function leadsSheet_() {
  return findTabByHeaders_(CONFIG.leadsTab, ['Lead ID', 'Created', 'Name'], 'leads');
}

/** The re-enquiry log. Optional - returns null if this sheet has no such tab. */
function followupsSheet_() {
  try {
    return findTabByHeaders_(CONFIG.followupsTab, ['Logged At', 'Lead ID', 'Outcome'], 'follow-ups');
  } catch (err) {
    return null;
  }
}

/** Reads a tab into row objects keyed by header, remembering where data starts. */
function readTable_(sheet) {
  var values = sheet.getDataRange().getValues();
  if (!values.length) return { headers: [], rows: [], firstDataRow: 2 };

  var headers = [];
  for (var h = 0; h < values[0].length; h++) headers.push(String(values[0][h]).trim());

  var rows = [];
  for (var r = 1; r < values.length; r++) {
    var raw = values[r];
    var obj = {};
    for (var c = 0; c < headers.length; c++) if (headers[c]) obj[headers[c]] = raw[c];
    rows.push(obj); // index stays aligned with the sheet: sheetRow = firstDataRow + index
  }
  return { headers: headers, rows: rows, firstDataRow: 2 };
}

/** Returns the 1-based column index of the marker, appending it if absent. */
function ensureMarkerColumn_(sheet, columnName) {
  var lastCol = Math.max(1, sheet.getLastColumn());
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  for (var i = 0; i < headers.length; i++) {
    if (String(headers[i]).trim() === columnName) return i + 1;
  }
  var col = lastCol + 1;
  sheet.getRange(1, col)
    .setValue(columnName)
    .setNote('Written by the Twenty CRM sync. A value here means the row is already ' +
             'in Twenty. Clearing it will re-create the record.');
  SpreadsheetApp.flush();
  return col;
}
