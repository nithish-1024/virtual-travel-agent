import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const bankPattern = /^trip-replay-[a-f0-9-]{36}$/;
const participantName = /^[\p{L}][\p{L}\p{M} .'-]{0,39}$/u;
const fieldNames = [
  'origin', 'destination', 'partySize', 'nights', 'dates', 'totalBudgetINR',
  'transferCapINR', 'stepFree', 'accessibleHotel', 'arriveBy', 'returnAfter',
  'minimumTransferMinutes',
];
const requiredFields = [
  'origin', 'destination', 'partySize', 'nights', 'dates', 'totalBudgetINR',
  'transferCapINR', 'stepFree', 'accessibleHotel',
];
const numericFields = new Set(['partySize', 'nights', 'totalBudgetINR', 'transferCapINR', 'minimumTransferMinutes']);
const booleanFields = new Set(['stepFree', 'accessibleHotel']);

export const groupTripInventory = Object.freeze({
  outbound: [
    { id: 'out-train', name: 'Deccan Express · Hyderabad to Bengaluru', unitPriceINR: 2800, seats: 8, stepFree: true, departAt: '07:30', arriveAt: '16:00', durationMinutes: 510 },
    { id: 'out-flight', name: 'Sample Air · Hyderabad to Bengaluru', unitPriceINR: 6500, seats: 2, stepFree: true, departAt: '09:00', arriveAt: '10:25', durationMinutes: 85 },
    { id: 'out-coach', name: 'Overnight coach · Hyderabad to Bengaluru', unitPriceINR: 2100, seats: 8, stepFree: false, departAt: '20:00', arriveAt: '06:30', durationMinutes: 630 },
  ],
  transfer: [
    { id: 'metro', name: 'Metro connection', unitPriceINR: 380, seats: 8, handoffMinutes: 20, stepFree: true },
    { id: 'airport-bus', name: 'Airport bus connection', unitPriceINR: 720, seats: 8, handoffMinutes: 45, stepFree: true },
    { id: 'walk-transfer', name: 'Footbridge transfer', unitPriceINR: 290, seats: 8, handoffMinutes: 38, stepFree: false },
    { id: 'accessible-taxi', name: 'Accessible taxi', unitPriceINR: 1450, seats: 4, handoffMinutes: 60, stepFree: true },
  ],
  hotel: [
    { id: 'garden-stay', name: 'Garden Stay · step-free room', roomNightINR: 2200, rooms: 3, accessibleRoom: true, stepFree: true },
    { id: 'central-inn', name: 'Central Inn · standard room', roomNightINR: 1650, rooms: 3, accessibleRoom: false, stepFree: false },
    { id: 'lake-house', name: 'Lake House · step-free room', roomNightINR: 3100, rooms: 1, accessibleRoom: true, stepFree: true },
  ],
  return: [
    { id: 'return-train', name: 'Deccan Express · Bengaluru to Hyderabad', unitPriceINR: 2800, seats: 8, stepFree: true, departAt: '14:30', arriveAt: '23:00', durationMinutes: 510 },
    { id: 'return-flight', name: 'Sample Air · Bengaluru to Hyderabad', unitPriceINR: 6500, seats: 2, stepFree: true, departAt: '16:00', arriveAt: '17:25', durationMinutes: 85 },
    { id: 'return-coach', name: 'Overnight coach · Bengaluru to Hyderabad', unitPriceINR: 2100, seats: 8, stepFree: false, departAt: '20:00', arriveAt: '06:30', durationMinutes: 630 },
  ],
});

function extractionSchemaFor(messageCount, allowedFields = fieldNames) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      claims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            field: { type: 'string', enum: allowedFields },
            value: { type: 'string' },
            messageIndex: { type: 'integer', enum: Array.from({ length: messageCount }, (_, index) => index) },
          },
          required: ['field', 'value', 'messageIndex'],
        },
        maxItems: 80,
      },
    },
    required: ['claims'],
  };
}

function cleanText(value, max = 180) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
}

function normalizeValue(field, raw) {
  if (numericFields.has(field)) {
    const digits = typeof raw === 'number' ? raw : Number(String(raw).replace(/[^\d.-]/g, ''));
    if (!Number.isInteger(digits)) return null;
    if (field === 'partySize') return digits >= 1 && digits <= 8 ? digits : null;
    if (field === 'nights') return digits >= 1 && digits <= 14 ? digits : null;
    if (field === 'totalBudgetINR') return digits >= 1 && digits <= 1000000 ? digits : null;
    if (field === 'transferCapINR') return digits >= 0 && digits <= 100000 ? digits : null;
    return digits >= 0 && digits <= 180 ? digits : null;
  }
  if (booleanFields.has(field)) {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string' && /^(true|false)$/i.test(raw.trim())) return raw.trim().toLowerCase() === 'true';
    return null;
  }
  if (field === 'arriveBy' || field === 'returnAfter') {
    const value = cleanText(String(raw), 16);
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null;
  }
  const value = cleanText(String(raw), 100);
  return value || null;
}

function canonical(value) {
  if (typeof value === 'string') return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return String(value);
}

function isCorrection(text) {
  return /\b(correction|clarification answer|actually|instead|update|changed|i meant|make that)\b/i.test(text);
}

function validateParticipants(participants) {
  if (!Array.isArray(participants) || participants.length < 3 || participants.length > 4) {
    throw new Error('Choose three or four named participants.');
  }
  const names = participants.map(value => cleanText(value, 40));
  if (names.some(name => !participantName.test(name))) throw new Error('Participant names must be 1–40 letters, spaces, or simple punctuation.');
  if (new Set(names.map(name => name.toLocaleLowerCase())).size !== names.length) throw new Error('Participant names must be unique.');
  return names;
}

function sourceFor(message, quote) {
  return { type: 'message', messageId: message.message_id, speaker: message.speaker, quote: cleanText(quote, 500) };
}

const numberWords = new Map([
  ['zero', 0], ['one', 1], ['two', 2], ['three', 3], ['four', 4],
  ['five', 5], ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9],
  ['ten', 10], ['eleven', 11], ['twelve', 12], ['thirteen', 13],
  ['fourteen', 14],
]);

function numberIsPresent(text, value) {
  const digits = String(value);
  if (new RegExp('(^|\\D)' + digits + '(?!\\d)').test(text.replace(/,/g, ''))) return true;
  const word = [...numberWords].find(([, number]) => number === value)?.[0];
  return Boolean(word && new RegExp('\\b' + word + '\\b', 'i').test(text));
}

function dateParts(text) {
  const month = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  const matches = [...text.matchAll(new RegExp('\\b(' + month + ')\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b', 'gi'))];
  return matches.map(match => ({ month: match[1].toLowerCase().replace(/\.$/, ''), day: Number(match[2]), year: match[3] || null }));
}

function messageSentences(text) {
  return text.match(/[^.!?\n]+(?:[.!?]+|$)|[^\n]+$/g)?.map(part => part.trim()).filter(Boolean) || [text];
}

function supportsClaim(field, value, text) {
  if (field === 'origin' || field === 'destination') return canonical(text).includes(canonical(value));
  if (field === 'dates') {
    const expectedParts = dateParts(String(value));
    const sourceParts = dateParts(text);
    const datePhraseMatches = canonical(text.replace(/[–—]/g, '-')).includes(canonical(String(value).replace(/[–—]/g, '-')));
    if (datePhraseMatches) return true;
    return expectedParts.length > 0 && expectedParts.every(expected => sourceParts.some(actual =>
      actual.month.startsWith(expected.month.slice(0, 3)) && actual.day === expected.day && (!expected.year || actual.year === expected.year)));
  }
  if (field === 'partySize') return numberIsPresent(text, value) && /\b(adults?|people|persons?|travelers?|travellers?|passengers?|group)\b/i.test(text);
  if (field === 'nights') return numberIsPresent(text, value) && /\bnights?\b/i.test(text);
  if (field === 'totalBudgetINR') return numberIsPresent(text, value) && /(₹|\bINR\b|\brupees?\b|\bbudget\b|\bceiling\b|\btotal\b)/i.test(text);
  if (field === 'transferCapINR') return numberIsPresent(text, value) && /\bper[- ](?:person|traveler|traveller|head)\b|\bper\s+(?:person|traveler|traveller|head)\b/i.test(text) && /\btransfer\b|\bconnection\b|\bairport\b/i.test(text);
  if (field === 'minimumTransferMinutes') return numberIsPresent(text, value) && /\bminutes?\b/i.test(text) && /\b(minimum|at least|buffer|transfer)\b/i.test(text);
  if (field === 'arriveBy' || field === 'returnAfter') return text.includes(value);
  if (field === 'stepFree' || field === 'accessibleHotel') {
    const cue = field === 'stepFree'
      ? /step[- ]free|wheelchair[- ]accessible/i
      : /accessible\s+(?:hotel|room|stay)|step[- ]free\s+(?:hotel|room|stay)/i;
    if (!cue.test(text)) return false;
    const negative = /\b(?:no|not|without|avoid)\b[^.!?]{0,32}(?:step[- ]free|wheelchair[- ]accessible|accessible\s+(?:hotel|room|stay))/i.test(text)
      || /(?:step[- ]free|wheelchair[- ]accessible|accessible\s+(?:hotel|room|stay))[^.!?]{0,24}\b(?:not required|not needed|unnecessary)\b/i.test(text);
    return value === !negative;
  }
  return false;
}

function evidenceSentence(field, value, text) {
  return messageSentences(text).find(sentence => supportsClaim(field, value, sentence)) || null;
}

function createBriefFromClaims(messages, claims) {
  if (!Array.isArray(claims) || claims.length > 80) throw new Error('The local model did not return a bounded claims list.');
  const grouped = new Map(fieldNames.map(name => [name, []]));
  for (const claim of claims) {
    if (!claim || !grouped.has(claim.field)) throw new Error('The local model returned an unsupported brief field.');
    if (typeof claim.value === 'string' && claim.value.trim() === '' && !requiredFields.includes(claim.field)) continue;
    const message = Number.isInteger(claim.messageIndex) ? messages[claim.messageIndex] : null;
    if (!message) {
      throw new Error('A brief claim could not be verified against its cited message.');
    }
    const value = normalizeValue(claim.field, claim.value);
    if (value === null) throw new Error('A brief claim has an invalid value for ' + claim.field + '.');
    const quote = evidenceSentence(claim.field, value, message.body);
    if (!quote) throw new Error('A brief claim could not be verified against its cited message.');
    grouped.get(claim.field).push({ value, source: sourceFor(message, quote), order: message.sequence, messageText: message.body });
  }

  const fields = {};
  const issues = [];
  for (const field of fieldNames) {
    const claimsForField = grouped.get(field);
    if (!claimsForField.length) continue;
    const distinct = new Map(claimsForField.map(claim => [canonical(claim.value), claim]));
    let selected;
    if (distinct.size > 1) {
      const latest = claimsForField.reduce((a, b) => a.order > b.order ? a : b);
      if (isCorrection(latest.messageText)) selected = latest;
      else issues.push({ field, type: 'conflict', claims: claimsForField.map(claim => ({ value: claim.value, source: claim.source })) });
    } else selected = claimsForField[0];
    if (selected) fields[field] = { value: selected.value, source: selected.source };
  }

  for (const field of requiredFields) {
    if (!fields[field] && !issues.some(issue => issue.field === field)) issues.push({ field, type: 'missing' });
  }
  return { fields, issues };
}

function questionFor(issue) {
  const labels = {
    origin: 'Which city should the trip start in?',
    destination: 'Which city is the group travelling to?',
    partySize: 'How many travelers should the plan cover?',
    nights: 'How many hotel nights should the plan cover?',
    dates: 'What dates should the sample trip cover?',
    totalBudgetINR: 'What is the total budget for the whole group trip, including all four items?',
    transferCapINR: 'What is the per-traveler transfer cap? This is separate from the total group-trip budget.',
    stepFree: 'Is a step-free route required for the whole trip?',
    accessibleHotel: 'Is an accessible hotel room required?',
    arriveBy: 'What is the latest acceptable arrival time? Reply “no deadline” if there is none.',
    returnAfter: 'What is the earliest acceptable return departure? Reply “no deadline” if there is none.',
    minimumTransferMinutes: 'What minimum transfer time should I use?',
  };
  const label = labels[issue.field] || 'Please clarify ' + issue.field + '.';
  if (issue.type !== 'conflict') return label;
  const values = issue.claims.map(claim => String(claim.value)).join(' or ');
  return 'I found conflicting values for ' + issue.field + ' (' + values + '). ' + label;
}

function parseMemory(memories) {
  const values = new Map();
  const accepted = [];
  for (const item of Array.isArray(memories) ? memories.slice(0, 12) : []) {
    const text = typeof item?.text === 'string' ? item.text.slice(0, 1200) : '';
    const match = text.match(/\bconfirmed\b.{0,90}?\b(?:minimum|at least)\b.{0,65}?\b(\d{1,3})\s*(?:minutes?|mins?)\b/i);
    if (!match) continue;
    const minutes = Number(match[1]);
    if (minutes < 5 || minutes > 180) continue;
    values.set(minutes, true);
    accepted.push({ id: typeof item.id === 'string' ? item.id : null, text, minutes });
  }
  return { values: [...values.keys()], memories: accepted };
}

function timeMinutes(value) {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return null;
  const parts = value.split(':').map(Number);
  return parts[0] * 60 + parts[1];
}

function cityKey(value) {
  return cleanText(value, 100).toLocaleLowerCase().replace(/[^a-z]/g, '');
}

function evaluateOption(kind, option, brief, memoryFloor) {
  const fields = brief.fields;
  const party = fields.partySize.value;
  const reasons = [];
  let amountINR;
  if (kind === 'hotel') {
    const roomsNeeded = Math.ceil(party / 2);
    amountINR = option.roomNightINR * roomsNeeded * fields.nights.value;
    if (option.rooms < roomsNeeded) reasons.push('Not enough rooms available');
    if (fields.accessibleHotel.value && !option.accessibleRoom) reasons.push('No verified accessible room');
    if (fields.stepFree.value && !option.stepFree) reasons.push('Hotel path is not step-free');
  } else {
    amountINR = option.unitPriceINR * party;
    if (option.seats < party) reasons.push('Not enough seats available');
    if (fields.stepFree.value && !option.stepFree) reasons.push('Not step-free');
    if (kind === 'transfer') {
      if (option.unitPriceINR > fields.transferCapINR.value) reasons.push('Over the per-traveler transfer cap');
      const explicit = fields.minimumTransferMinutes?.value || 0;
      const floor = Math.max(explicit, memoryFloor || 0);
      if (option.handoffMinutes < floor) reasons.push('Below the ' + floor + '-minute transfer minimum');
    }
    if (kind === 'outbound' && fields.arriveBy?.value) {
      const deadline = timeMinutes(fields.arriveBy.value);
      const arrival = timeMinutes(option.arriveAt);
      if (deadline !== null && arrival !== null && arrival > deadline) reasons.push('Arrives after the requested time');
    }
    if (kind === 'return' && fields.returnAfter?.value) {
      const earliest = timeMinutes(fields.returnAfter.value);
      const departure = timeMinutes(option.departAt);
      if (earliest !== null && departure !== null && departure < earliest) reasons.push('Departs before the requested time');
    }
  }
  return { kind, id: option.id, name: option.name, amountINR, unitPriceINR: option.unitPriceINR ?? option.roomNightINR, reasons, option };
}

function makePlan(brief, memory, selections = {}) {
  const origin = cityKey(brief.fields.origin.value);
  const destination = cityKey(brief.fields.destination.value);
  const supported = origin === 'hyderabad' && destination === 'bengaluru';
  if (!supported) return {
    match: false,
    status: 'no_match',
    explanation: 'No synthetic inventory is available for this city pair. No live search was performed.',
    totalINR: null,
    budgetINR: brief.fields.totalBudgetINR.value,
    items: [],
    selections: {},
    memory,
  };

  const transferValues = memory?.values || [];
  const memoryConflict = transferValues.length > 1;
  const memoryFloor = transferValues.length === 1 ? transferValues[0] : 0;
  const catalog = {
    outbound: groupTripInventory.outbound,
    transfer: groupTripInventory.transfer,
    hotel: groupTripInventory.hotel,
    return: groupTripInventory.return,
  };
  const evaluated = {};
  for (const kind of Object.keys(catalog)) evaluated[kind] = catalog[kind].map(option => evaluateOption(kind, option, brief, memoryFloor));

  if (memoryConflict) {
    for (const item of evaluated.transfer) item.reasons.push('Conflicting saved transfer lessons need traveler clarification');
  }

  const orderedKinds = ['outbound', 'transfer', 'hotel', 'return'];
  const lists = orderedKinds.map(kind => {
    const requestedId = selections[kind];
    if (!requestedId) return evaluated[kind].filter(item => item.reasons.length === 0);
    const requested = evaluated[kind].find(item => item.id === requestedId);
    if (!requested) throw new Error('The selected ' + kind + ' option is not in the sample inventory.');
    return [requested];
  });
  const combinations = [];
  if (lists.every(list => list.length)) {
    for (const a of lists[0]) for (const b of lists[1]) for (const c of lists[2]) for (const d of lists[3]) {
      const items = [a, b, c, d];
      const total = items.reduce((sum, item) => sum + item.amountINR, 0);
      combinations.push({ items, total });
    }
  }
  combinations.sort((a, b) => a.total - b.total);
  const budget = brief.fields.totalBudgetINR.value;
  const constraintValid = combinations.filter(combo => combo.items.every(item => item.reasons.length === 0));
  const eligible = constraintValid.find(combo => combo.total <= budget);
  const selected = eligible || combinations[0] || null;
  const selectedIds = selected ? Object.fromEntries(selected.items.map(item => [item.kind, item.id])) : selections;
  const selectedItems = selected ? selected.items.map(item => ({
    kind: item.kind,
    id: item.id,
    name: item.name,
    amountINR: item.amountINR,
    unitPriceINR: item.unitPriceINR,
    details: item.kind === 'transfer'
      ? item.option.handoffMinutes + ' min handoff · ' + (item.option.stepFree ? 'step-free' : 'not step-free')
      : item.kind === 'hotel'
        ? brief.fields.nights.value + ' nights · ' + Math.ceil(brief.fields.partySize.value / 2) + ' rooms · ' + (item.option.accessibleRoom ? 'accessible room' : 'standard room')
        : item.option.departAt + '–' + item.option.arriveAt + ' · ' + item.option.durationMinutes + ' min',
    reasons: item.reasons,
  })) : [];

  const blockers = [];
  if (memoryConflict) blockers.push('Saved transfer lessons conflict; confirm one with the traveler.');
  if (!combinations.length) {
    for (let index = 0; index < orderedKinds.length; index += 1) {
      const kind = orderedKinds[index];
      if (!lists[index].length) {
        const reasons = evaluated[kind].flatMap(item => item.reasons);
        blockers.push('No eligible ' + kind + ' option' + (reasons.length ? ': ' + [...new Set(reasons)].join('; ') : '.') );
      }
    }
  } else if (!constraintValid.length) {
    const failed = [...new Set(combinations.flatMap(combo => combo.items.flatMap(item => item.reasons)))];
    blockers.push('The selected replacement failed: ' + failed.join('; ') + '.');
  } else if (!eligible) blockers.push('The least expensive complete option set costs ₹' + constraintValid[0].total.toLocaleString('en-IN') + ', above the ₹' + budget.toLocaleString('en-IN') + ' total group budget.');

  return {
    match: Boolean(eligible) && !memoryConflict,
    status: eligible && !memoryConflict ? 'eligible' : 'no_match',
    explanation: eligible && !memoryConflict ? 'All four synthetic items pass availability, timing, accessibility, transfer-cap, and total-budget checks.' : blockers.join(' '),
    totalINR: selected ? selected.total : null,
    budgetINR: budget,
    transferCapINRPerTraveler: brief.fields.transferCapINR.value,
    memoryFloorMinutes: memoryFloor,
    selections: selectedIds,
    items: selectedItems,
    alternatives: Object.fromEntries(orderedKinds.map(kind => [kind, evaluated[kind].map(item => ({
      id: item.id, name: item.name, amountINR: item.amountINR, reasons: item.reasons,
    }))])),
    blockers,
    memory,
  };
}

export function createGroupTripService({ databasePath = ':memory:', memoryCall, ollamaFetch = fetch, model = 'qwen3.5:4b-q4_K_M', now = () => new Date().toISOString() } = {}) {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_trip_sessions (
      session_id TEXT PRIMARY KEY,
      traveler_bank TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      status TEXT NOT NULL,
      brief_json TEXT,
      pending_question_json TEXT,
      plan_json TEXT,
      plan_version INTEGER NOT NULL DEFAULT 0,
      approved_version INTEGER,
      reservation_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS group_trip_sessions_traveler_idx ON group_trip_sessions(traveler_bank, created_at DESC);
    CREATE TABLE IF NOT EXISTS group_trip_messages (
      message_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES group_trip_sessions(session_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      speaker TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(session_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS group_trip_preferences (
      traveler_bank TEXT PRIMARY KEY,
      transfer_min_minutes INTEGER NOT NULL,
      document_id TEXT NOT NULL,
      memory_id TEXT,
      source_label TEXT NOT NULL,
      revision INTEGER NOT NULL,
      confirmed_at TEXT NOT NULL
    );
  `);

  const selectSession = db.prepare('SELECT * FROM group_trip_sessions WHERE session_id = ?');
  const selectMessages = db.prepare('SELECT message_id, sequence, speaker, body, created_at FROM group_trip_messages WHERE session_id = ? ORDER BY sequence');

  function requireBank(bank) {
    if (typeof bank !== 'string' || !bankPattern.test(bank)) throw new Error('Missing or invalid demo traveler.');
  }

  function rowState(row) {
    if (!row) return null;
    return {
      sessionId: row.session_id,
      travelerId: row.traveler_bank,
      participants: JSON.parse(row.participants_json),
      status: row.status,
      messages: selectMessages.all(row.session_id).map(message => ({
        id: message.message_id,
        sequence: message.sequence,
        speaker: message.speaker,
        body: message.body,
        createdAt: message.created_at,
      })),
      brief: row.brief_json ? JSON.parse(row.brief_json) : null,
      pendingQuestion: row.pending_question_json ? JSON.parse(row.pending_question_json) : null,
      plan: row.plan_json ? JSON.parse(row.plan_json) : null,
      planVersion: row.plan_version,
      approvedVersion: row.approved_version,
      reservation: row.reservation_json ? JSON.parse(row.reservation_json) : null,
    };
  }

  function ownedSession(sessionId, bank) {
    requireBank(bank);
    if (typeof sessionId !== 'string' || !/^group-[a-f0-9-]{36}$/.test(sessionId)) throw new Error('Missing or invalid trip session ID.');
    const row = selectSession.get(sessionId);
    if (!row || row.traveler_bank !== bank) throw new Error('That trip session does not belong to this demo traveler.');
    return row;
  }

  function invalidatePlan(sessionId) {
    db.prepare(`UPDATE group_trip_sessions SET status = 'collecting', plan_json = NULL, plan_version = plan_version + 1,
      approved_version = NULL, reservation_json = NULL, updated_at = ? WHERE session_id = ?`).run(now(), sessionId);
  }

  function current({ bank }) {
    requireBank(bank);
    const row = db.prepare('SELECT * FROM group_trip_sessions WHERE traveler_bank = ? ORDER BY rowid DESC LIMIT 1').get(bank);
    return { session: rowState(row) };
  }

  function create({ bank, participants }) {
    requireBank(bank);
    const names = validateParticipants(participants);
    const id = 'group-' + randomUUID();
    const stamp = now();
    db.prepare(`INSERT INTO group_trip_sessions(session_id,traveler_bank,participants_json,status,created_at,updated_at)
      VALUES(?,?,?,'collecting',?,?)`).run(id, bank, JSON.stringify(names), stamp, stamp);
    return { session: rowState(selectSession.get(id)) };
  }

  function appendMessage({ bank, sessionId, speaker, body }) {
    const row = ownedSession(sessionId, bank);
    const participants = JSON.parse(row.participants_json);
    const text = typeof body === 'string' ? body.trim() : '';
    if (!participants.includes(speaker)) throw new Error('Select one of this session’s named speakers.');
    if (text.length < 1 || text.length > 3000) throw new Error('A message must be between 1 and 3,000 characters.');
    const last = db.prepare('SELECT COALESCE(MAX(sequence),0) AS value FROM group_trip_messages WHERE session_id = ?').get(sessionId).value;
    if (last >= 80) throw new Error('This demo conversation reached its 80-message limit. Start a new trip session to continue.');
    const id = 'msg-' + randomUUID();
    db.prepare('INSERT INTO group_trip_messages(message_id,session_id,sequence,speaker,body,created_at) VALUES(?,?,?,?,?,?)')
      .run(id, sessionId, last + 1, speaker, text, now());
    invalidatePlan(sessionId);
    db.prepare(`UPDATE group_trip_sessions SET status='collecting', brief_json=NULL, pending_question_json=NULL, updated_at=? WHERE session_id=?`)
      .run(now(), sessionId);
    return { messageId: id, session: rowState(selectSession.get(sessionId)) };
  }

  async function extract({ bank, sessionId }) {
    const row = ownedSession(sessionId, bank);
    const messages = selectMessages.all(sessionId).map(message => ({ messageId: message.message_id, speaker: message.speaker, text: message.body }));
    if (!messages.length) throw new Error('Add conversation messages before building the brief.');
    const transcriptSize = messages.reduce((sum, message) => sum + message.text.length, 0);
    if (transcriptSize > 24000) throw new Error('This conversation is too long for one local extraction. Start a fresh session or use manual review.');
    try {
      const modelMessages = messages.map((message, messageIndex) => ({ messageIndex, speaker: message.speaker, text: message.text }));
      const requestClaims = async (allowedFields, system) => {
        const response = await ollamaFetch('http://127.0.0.1:11434/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(90000),
          body: JSON.stringify({
            model,
            stream: false,
            think: false,
            format: extractionSchemaFor(messages.length, allowedFields),
            options: { temperature: 0, num_predict: allowedFields.length < fieldNames.length ? 500 : 1300 },
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: JSON.stringify(modelMessages) },
            ],
          }),
        });
        if (!response.ok) throw new Error('Ollama returned HTTP ' + response.status + '.');
        const payload = await response.json();
        const content = payload?.message?.content;
        if (typeof content !== 'string') throw new Error('Ollama returned no structured message.');
        return JSON.parse(content)?.claims;
      };
      const baseSystem = 'There are exactly ' + messages.length + ' messages. Their zero-based indexes are 0 through ' + (messages.length - 1) + '. Extract every trip fact explicitly written. Return one claim per fact with field, value, and the index of the message that states it. Never use any other index, count claims as indexes, repeat facts, or invent details. Include explicit cities, traveler count, dates, group total budget, per-person transfer cap, accessibility requirements, hotel nights, and stated times. Do not infer absent facts. Keep genuinely conflicting claims separate; a later statement wins only when it explicitly corrects an earlier value. Values are strings: digits for counts and INR, true/false for yes/no fields, city names and date phrases as written, and HH:MM for stated times. Do not return evidence quotes; the application verifies each value against the cited message and creates its source excerpt. Return only JSON.';
      const initialClaims = await requestClaims(fieldNames, baseSystem);
      const sourceMessages = messages.map((message, index) => ({
        message_id: message.messageId,
        speaker: message.speaker,
        body: message.text,
        sequence: index + 1,
      }));
      let result = createBriefFromClaims(sourceMessages, initialClaims);
      const missingFields = result.issues.filter(issue => issue.type === 'missing' && requiredFields.includes(issue.field)).map(issue => issue.field);
      if (missingFields.length) {
        const descriptions = {
          origin: 'the stated starting city',
          destination: 'the stated destination city',
          partySize: 'the explicitly stated number of travelers',
          nights: 'the explicitly stated hotel-night count',
          dates: 'the stated trip dates',
          totalBudgetINR: 'the stated total group-trip budget in INR',
          transferCapINR: 'the stated per-traveler transfer cap in INR',
          stepFree: 'whether the speakers explicitly require step-free transport',
          accessibleHotel: 'whether the speakers explicitly require an accessible or step-free hotel room/stay',
        };
        const guidance = missingFields.map(field => field + ' = ' + descriptions[field]).join('; ');
        const targetedSystem = 'Review all messages again, but extract only these missing fields: ' + guidance + '. There are exactly ' + messages.length + ' messages with zero-based indexes 0 through ' + (messages.length - 1) + '. Return one claim for each field only when explicitly stated, using the index of the exact source message. Do not return any other field, repeat a claim, or infer absent facts. Values are strings: digits for counts and INR, true/false for explicit yes/no requirements, and date phrases as stated. Return only JSON.';
        const supplementalClaims = await requestClaims(missingFields, targetedSystem);
        result = createBriefFromClaims(sourceMessages, [...(initialClaims || []), ...(supplementalClaims || [])]);
      }
      const issue = result.issues[0] || null;
      const brief = { mode: 'local_ollama_candidate', fields: result.fields, issues: result.issues, model };
      db.prepare(`UPDATE group_trip_sessions SET brief_json=?, pending_question_json=?, status=?, plan_json=NULL,
        plan_version=plan_version+1, approved_version=NULL, reservation_json=NULL, updated_at=? WHERE session_id=?`)
        .run(JSON.stringify(brief), issue ? JSON.stringify({ ...issue, question: questionFor(issue) }) : null, issue ? 'needs_clarification' : 'brief_ready', now(), sessionId);
      return { session: rowState(selectSession.get(sessionId)), manualFallback: false };
    } catch (error) {
      const fallback = { mode: 'manual_fallback', reason: cleanText(error?.message || 'Local extraction failed.', 220), fields: {}, issues: [] };
      db.prepare(`UPDATE group_trip_sessions SET brief_json=?, pending_question_json=NULL, status='manual_review', plan_json=NULL,
        plan_version=plan_version+1, approved_version=NULL, reservation_json=NULL, updated_at=? WHERE session_id=?`)
        .run(JSON.stringify(fallback), now(), sessionId);
      return { session: rowState(selectSession.get(sessionId)), manualFallback: true };
    }
  }

  function saveBrief({ bank, sessionId, fields }) {
    const row = ownedSession(sessionId, bank);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Provide a brief object.');
    const messages = selectMessages.all(sessionId);
    const resultFields = {};
    for (const field of fieldNames) {
      const input = fields[field];
      if (!input || !Object.hasOwn(input, 'value')) continue;
      let value = normalizeValue(field, input.value);
      if (field === 'arriveBy' && String(input.value).toLowerCase() === 'no deadline') value = null;
      if (field === 'returnAfter' && String(input.value).toLowerCase() === 'no deadline') value = null;
      if (value === null && requiredFields.includes(field)) throw new Error('Enter a valid value for ' + field + '.');
      if (value === null && input.value !== '' && input.value !== null) throw new Error('Enter a valid value for ' + field + '.');
      if (value === null) continue;
      let source = { type: 'manual', label: 'Manual fallback or correction; no message source was selected.' };
      if (input.sourceMessageId) {
        const message = messages.find(item => item.message_id === input.sourceMessageId);
        if (!message) throw new Error('A selected source message does not belong to this trip.');
        source = sourceFor(message, message.body);
      }
      resultFields[field] = { value, source };
    }
    const issues = requiredFields.filter(field => !resultFields[field]).map(field => ({ field, type: 'missing' }));
    if (issues.length) {
      const brief = { mode: row.brief_json ? JSON.parse(row.brief_json).mode : 'manual_fallback', fields: resultFields, issues };
      db.prepare(`UPDATE group_trip_sessions SET brief_json=?, pending_question_json=?, status='needs_clarification', updated_at=? WHERE session_id=?`)
        .run(JSON.stringify(brief), JSON.stringify({ ...issues[0], question: questionFor(issues[0]) }), now(), sessionId);
      return { session: rowState(selectSession.get(sessionId)), saved: false };
    }
    const brief = { mode: row.brief_json ? JSON.parse(row.brief_json).mode : 'manual_fallback', fields: resultFields, issues: [] };
    db.prepare(`UPDATE group_trip_sessions SET brief_json=?, pending_question_json=NULL, status='brief_ready', plan_json=NULL,
      plan_version=plan_version+1, approved_version=NULL, reservation_json=NULL, updated_at=? WHERE session_id=?`)
      .run(JSON.stringify(brief), now(), sessionId);
    return { session: rowState(selectSession.get(sessionId)), saved: true };
  }

  function recordPreference({ bank, minutes, memoryId = null }) {
    requireBank(bank);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 180) throw new Error('Invalid confirmed transfer minimum.');
    const old = db.prepare('SELECT revision FROM group_trip_preferences WHERE traveler_bank=?').get(bank);
    const revision = old ? old.revision + 1 : 1;
    db.prepare(`INSERT INTO group_trip_preferences(traveler_bank,transfer_min_minutes,document_id,memory_id,source_label,revision,confirmed_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(traveler_bank) DO UPDATE SET transfer_min_minutes=excluded.transfer_min_minutes,
      document_id=excluded.document_id,memory_id=excluded.memory_id,source_label=excluded.source_label,revision=excluded.revision,confirmed_at=excluded.confirmed_at`)
      .run(bank, minutes, 'confirmed-transfer-preference', memoryId, 'Incident Log · traveler confirmed this transfer minimum', revision, now());
    return db.prepare('SELECT transfer_min_minutes,memory_id,source_label,revision,confirmed_at FROM group_trip_preferences WHERE traveler_bank=?').get(bank);
  }

  async function plan({ bank, sessionId, useMemory = false }) {
    const row = ownedSession(sessionId, bank);
    if (row.status === 'needs_clarification') throw new Error('Answer the blocking clarification before planning.');
    if (!row.brief_json) throw new Error('Build or manually review a brief before planning.');
    const brief = JSON.parse(row.brief_json);
    const missing = requiredFields.filter(field => !brief.fields[field]);
    if (missing.length) throw new Error('The reviewed brief is missing: ' + missing.join(', ') + '.');
    let recalled = [];
    if (useMemory) {
      if (typeof memoryCall !== 'function') throw new Error('Local Hindsight is unavailable. No preference was applied.');
      const result = await memoryCall(bank, 'recall', {
        query: 'What transfer buffer minimum did the traveler confirm in the Trip Replay Incident Log?',
        budget: 'low',
      });
      if (!Array.isArray(result?.results)) throw new Error('Local Hindsight returned no recall evidence. No preference was applied.');
      recalled = result.results;
    }
    const memory = parseMemory(recalled);
    const preference = db.prepare('SELECT transfer_min_minutes,memory_id,source_label,revision,confirmed_at FROM group_trip_preferences WHERE traveler_bank=?').get(bank) || null;
    const memoryEvidence = memory.memories.map(item => ({
      id: item.id || 'confirmed-transfer-preference',
      text: item.text,
      minutes: item.minutes,
      source: 'Hindsight recall · confirmed transfer preference',
      appConfirmation: preference ? {
        label: preference.source_label,
        revision: preference.revision,
        confirmedAt: preference.confirmed_at,
      } : null,
    }));
    const baseline = makePlan(brief, { values: [], memories: [] });
    const result = makePlan(brief, { values: memory.values, memories: memoryEvidence });
    result.memoryRequested = Boolean(useMemory);
    result.memoryEvidence = memoryEvidence;
    result.baselineTransferId = baseline.selections.transfer || null;
    result.baselineTransferName = baseline.items.find(item => item.kind === 'transfer')?.name || null;
    result.memoryChangedRecommendation = useMemory && result.match && baseline.selections.transfer !== result.selections.transfer;
    db.prepare(`UPDATE group_trip_sessions SET status=?, plan_json=?, plan_version=plan_version+1, approved_version=NULL,
      reservation_json=NULL, updated_at=? WHERE session_id=?`)
      .run(result.match ? 'plan_ready' : 'no_match', JSON.stringify(result), now(), sessionId);
    return { session: rowState(selectSession.get(sessionId)) };
  }

  function replace({ bank, sessionId, kind, optionId }) {
    if (!['outbound', 'transfer', 'hotel', 'return'].includes(kind)) throw new Error('Choose one of the four itinerary items.');
    const row = ownedSession(sessionId, bank);
    if (!row.plan_json || !row.brief_json) throw new Error('Create a plan before replacing an item.');
    const current = JSON.parse(row.plan_json);
    const selections = { ...current.selections, [kind]: optionId };
    const memory = { values: current.memoryFloorMinutes ? [current.memoryFloorMinutes] : [], memories: current.memoryEvidence || [] };
    const result = makePlan(JSON.parse(row.brief_json), memory, selections);
    result.memoryRequested = current.memoryRequested;
    result.memoryEvidence = current.memoryEvidence || [];
    result.baselineTransferId = current.baselineTransferId || null;
    result.baselineTransferName = current.baselineTransferName || null;
    result.memoryChangedRecommendation = current.memoryChangedRecommendation || false;
    db.prepare(`UPDATE group_trip_sessions SET status=?, plan_json=?, plan_version=plan_version+1, approved_version=NULL,
      reservation_json=NULL, updated_at=? WHERE session_id=?`)
      .run(result.match ? 'plan_ready' : 'no_match', JSON.stringify(result), now(), sessionId);
    return { session: rowState(selectSession.get(sessionId)) };
  }

  function approve({ bank, sessionId, reviewed }) {
    const row = ownedSession(sessionId, bank);
    const plan = row.plan_json ? JSON.parse(row.plan_json) : null;
    if (reviewed !== true) throw new Error('Explicit review confirmation is required.');
    if (!plan?.match || plan.status !== 'eligible') throw new Error('Only a complete eligible plan can be reviewed for simulation.');
    db.prepare(`UPDATE group_trip_sessions SET status='approved', approved_version=plan_version, reservation_json=NULL, updated_at=? WHERE session_id=?`)
      .run(now(), sessionId);
    return { session: rowState(selectSession.get(sessionId)) };
  }

  function reserve({ bank, sessionId }) {
    const row = ownedSession(sessionId, bank);
    const plan = row.plan_json ? JSON.parse(row.plan_json) : null;
    if (row.reservation_json) {
      const prior = JSON.parse(row.reservation_json);
      if (prior.planVersion === row.plan_version) return { session: rowState(row), reservation: prior, duplicate: true };
    }
    if (!plan?.match || row.status !== 'approved' || row.approved_version !== row.plan_version) {
      throw new Error('Review and approve the current eligible plan before the hotel simulation.');
    }
    const hotel = plan.items.find(item => item.kind === 'hotel');
    if (!hotel) throw new Error('The approved plan has no eligible hotel item.');
    const receipt = {
      type: 'SIMULATED_HOTEL_RESERVATION',
      reference: 'SIM-HOTEL-' + randomUUID().slice(0, 8).toUpperCase(),
      hotel: hotel.name,
      amountINR: hotel.amountINR,
      planVersion: row.plan_version,
      createdAt: now(),
      message: 'Simulated locally. No supplier was contacted and no payment was taken.',
    };
    db.prepare(`UPDATE group_trip_sessions SET status='simulated_reserved', reservation_json=?, updated_at=? WHERE session_id=?`)
      .run(JSON.stringify(receipt), now(), sessionId);
    return { session: rowState(selectSession.get(sessionId)), reservation: receipt, duplicate: false };
  }

  return {
    open: current,
    create,
    appendMessage,
    extract,
    saveBrief,
    recordPreference,
    plan,
    replace,
    approve,
    reserve,
    state({ bank, sessionId }) { return { session: rowState(ownedSession(sessionId, bank)) }; },
    close() { db.close(); },
  };
}
