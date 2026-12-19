import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createGroupTripService } from './trip-replay-group.mjs';

const bank = () => 'trip-replay-' + randomUUID();
const claim = (field, value, message) => ({ field, value: String(value), messageIndex: message.messageIndex });

function scriptedOllama(buildClaims) {
  return async (_url, request) => {
    const input = JSON.parse(request.body);
    const messages = JSON.parse(input.messages[1].content);
    return Response.json({ message: { content: JSON.stringify({ claims: buildClaims(messages) }) } });
  };
}

async function addScenario(service, travelerBank, sessionId, { conflict = false, correction = false } = {}) {
  const firstText = conflict || correction
    ? 'We are 3 adults going from Hyderabad to Bengaluru from 12-13 June for two nights. Total group budget is ₹35,000.'
    : 'We are 3 adults going from Hyderabad to Bengaluru from 12 to 14 June for two nights. Total group budget is ₹35,000.';
  const first = await service.appendMessage({ bank: travelerBank, sessionId, speaker: 'Maya', body: firstText });
  const second = await service.appendMessage({ bank: travelerBank, sessionId, speaker: 'Dev', body: 'We need step-free transport and an accessible room. The transfer cap is ₹800 per traveler.' });
  const thirdText = correction
    ? 'Correction: The dates are 12-14 June for two nights.'
    : conflict ? 'The dates are 12-14 June.' : 'The trip is for two nights.';
  const third = await service.appendMessage({ bank: travelerBank, sessionId, speaker: 'Leena', body: thirdText });
  const asModelMessage = message => ({ messageIndex: message.sequence - 1, speaker: message.speaker, text: message.body });
  return { first: asModelMessage(first.session.messages[0]), second: asModelMessage(second.session.messages[1]), third: asModelMessage(third.session.messages[2]) };
}

function scenarioClaims(messages, mode = 'normal') {
  const first = messages[0];
  const second = messages[1];
  const third = messages[2];
  const claims = [
    claim('origin', 'Hyderabad', first),
    claim('destination', 'Bengaluru', first),
    claim('partySize', 3, first),
    claim('nights', 2, first),
    claim('totalBudgetINR', 35000, first),
    claim('transferCapINR', 800, second),
    claim('stepFree', true, second),
    claim('accessibleHotel', true, second),
  ];
  if (mode === 'conflict' || mode === 'correction') {
    claims.push(claim('dates', '12-13 June', first));
    claims.push(claim('dates', '12-14 June', third));
  } else {
    claims.push(claim('dates', '12 to 14 June', first));
  }
  if (mode === 'correction') claims.push(claim('nights', 2, third));
  if (mode === 'normal') claims.push(claim('dates', '12 to 14 June', first));
  return claims;
}

function makeService(t, options = {}) {
  const service = createGroupTripService({ databasePath: ':memory:', ...options });
  t.after(() => service.close());
  return service;
}

test('compact local claims are verified against original messages and keep exact source text', async t => {
  const service = makeService(t, { ollamaFetch: scriptedOllama(() => [
    { field: 'origin', value: 'Hyderabad', messageIndex: 0 },
    { field: 'destination', value: 'Bengaluru', messageIndex: 0 },
    { field: 'partySize', value: '3', messageIndex: 0 },
    { field: 'dates', value: 'January 15, 2027 to January 17, 2027', messageIndex: 0 },
    { field: 'totalBudgetINR', value: '32000', messageIndex: 0 },
    { field: 'transferCapINR', value: '800', messageIndex: 1 },
    { field: 'stepFree', value: 'true', messageIndex: 1 },
    { field: 'accessibleHotel', value: 'true', messageIndex: 1 },
    { field: 'nights', value: '2', messageIndex: 2 },
    { field: 'arriveBy', value: '', messageIndex: 0 },
  ]) });
  const travelerBank = bank();
  const session = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  await service.appendMessage({ bank: travelerBank, sessionId: session.sessionId, speaker: 'Maya', body: 'Let’s take three adults from Hyderabad to Bengaluru on January 15, 2027, and come home January 17, 2027. Total ceiling is ₹32,000.' });
  await service.appendMessage({ bank: travelerBank, sessionId: session.sessionId, speaker: 'Dev', body: 'Step-free transport and a step-free hotel are a must for this group. I can allow ₹800 per person for the airport transfer.' });
  await service.appendMessage({ bank: travelerBank, sessionId: session.sessionId, speaker: 'Leena', body: 'Let’s find a midrange stay for two nights, not luxury. Make sure we have a return option too.' });
  const result = await service.extract({ bank: travelerBank, sessionId: session.sessionId });
  assert.equal(result.manualFallback, false);
  assert.equal(result.session.status, 'brief_ready');
  assert.equal(result.session.brief.fields.totalBudgetINR.value, 32000);
  assert.equal(result.session.brief.fields.transferCapINR.value, 800);
  assert.equal(result.session.brief.fields.stepFree.value, true);
  assert.equal(result.session.brief.fields.accessibleHotel.value, true);
  assert.equal(result.session.brief.fields.dates.value, 'January 15, 2027 to January 17, 2027');
  assert.equal(result.session.brief.fields.origin.source.speaker, 'Maya');
  assert.match(result.session.brief.fields.origin.source.quote, /Let’s take three adults/);
  assert.equal(result.session.brief.fields.dates.source.messageId, result.session.messages[0].id);
});

test('missing explicit required fields receive one targeted extraction pass before a clarification is shown', async t => {
  const travelerBank = bank();
  let calls = 0;
  let retryFieldEnum = [];
  const service = makeService(t, {
    ollamaFetch: async (_url, request) => {
      calls += 1;
      const input = JSON.parse(request.body);
      const messages = JSON.parse(input.messages[1].content);
      if (calls === 1) {
        return Response.json({ message: { content: JSON.stringify({
          claims: scenarioClaims(messages).filter(item => !['partySize', 'stepFree'].includes(item.field)),
        }) } });
      }
      retryFieldEnum = input.format.properties.claims.items.properties.field.enum;
      return Response.json({ message: { content: JSON.stringify({ claims: [
        { field: 'partySize', value: '3', messageIndex: 0 },
        { field: 'stepFree', value: 'true', messageIndex: 1 },
      ] }) } });
    },
  });
  const session = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  await addScenario(service, travelerBank, session.sessionId);
  const result = await service.extract({ bank: travelerBank, sessionId: session.sessionId });
  assert.equal(calls, 2);
  assert.deepEqual(retryFieldEnum, ['partySize', 'stepFree']);
  assert.equal(result.manualFallback, false);
  assert.equal(result.session.status, 'brief_ready');
  assert.equal(result.session.brief.fields.partySize.value, 3);
  assert.equal(result.session.brief.fields.stepFree.value, true);
});

test('a compact claim with the wrong message index remains a labeled manual fallback', async t => {
  const service = makeService(t, { ollamaFetch: scriptedOllama(messages => [
    { field: 'transferCapINR', value: '800', messageIndex: 0 },
    ...scenarioClaims(messages),
  ]) });
  const travelerBank = bank();
  const session = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  await addScenario(service, travelerBank, session.sessionId);
  const result = await service.extract({ bank: travelerBank, sessionId: session.sessionId });
  assert.equal(result.manualFallback, true);
  assert.match(result.session.brief.reason, /could not be verified/i);
});

test('local sourced brief and explicit Hindsight recall change the transfer inside one total budget', async t => {
  const recallCalls = [];
  const service = makeService(t, {
    ollamaFetch: scriptedOllama(messages => scenarioClaims(messages)),
    memoryCall: async (travelerBank, operation, payload) => {
      recallCalls.push({ travelerBank, operation, payload });
      return { results: [{ id: 'memory-35', text: 'The traveler confirmed a minimum transfer buffer of 35 minutes after reviewing an incident lesson.' }] };
    },
  });
  const travelerBank = bank();
  const first = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  await addScenario(service, travelerBank, first.sessionId);
  const extracted = await service.extract({ bank: travelerBank, sessionId: first.sessionId });
  assert.equal(extracted.session.status, 'brief_ready');
  assert.equal(extracted.session.brief.fields.totalBudgetINR.value, 35000);
  assert.equal(extracted.session.brief.fields.transferCapINR.value, 800);
  assert.equal(extracted.session.brief.fields.totalBudgetINR.source.type, 'message');
  assert.equal(extracted.session.pendingQuestion, null);

  const baseline = await service.plan({ bank: travelerBank, sessionId: first.sessionId, useMemory: false });
  assert.equal(baseline.session.plan.items.find(item => item.kind === 'transfer').id, 'metro');
  assert.equal(recallCalls.length, 0);

  const remembered = await service.plan({ bank: travelerBank, sessionId: first.sessionId, useMemory: true });
  assert.equal(remembered.session.plan.items.find(item => item.kind === 'transfer').id, 'airport-bus');
  assert.equal(remembered.session.plan.memoryChangedRecommendation, true);
  assert.equal(remembered.session.plan.memoryEvidence[0].id, 'memory-35');
  assert.equal(remembered.session.plan.transferCapINRPerTraveler, 800);
  assert.ok(remembered.session.plan.totalINR <= remembered.session.plan.budgetINR);
  assert.equal(JSON.stringify(recallCalls[0].payload).includes('We are 3 adults'), false);
});

test('a real correction supersedes an earlier extracted date; an unresolved conflict asks one question', async t => {
  const correctionService = makeService(t, { ollamaFetch: scriptedOllama(messages => scenarioClaims(messages, 'correction')) });
  const travelerBank = bank();
  const correctionSession = correctionService.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  const refs = await addScenario(correctionService, travelerBank, correctionSession.sessionId, { correction: true });
  const corrected = await correctionService.extract({ bank: travelerBank, sessionId: correctionSession.sessionId });
  assert.equal(corrected.session.status, 'brief_ready');
  assert.equal(corrected.session.brief.fields.dates.value, '12-14 June');
  assert.equal(corrected.session.brief.fields.dates.source.messageId, corrected.session.messages[2].id);

  const conflictService = makeService(t, { ollamaFetch: scriptedOllama(messages => scenarioClaims(messages, 'conflict')) });
  const conflictSession = conflictService.create({ bank: bank(), participants: ['Maya', 'Dev', 'Leena'] }).session;
  await addScenario(conflictService, conflictSession.travelerId, conflictSession.sessionId, { conflict: true });
  const unresolved = await conflictService.extract({ bank: conflictSession.travelerId, sessionId: conflictSession.sessionId });
  assert.equal(unresolved.session.status, 'needs_clarification');
  assert.equal(unresolved.session.pendingQuestion.field, 'dates');
  assert.match(unresolved.session.pendingQuestion.question, /conflicting values/i);
});

test('manual fallback is labeled and cannot bypass constraints or approval gates', async t => {
  const service = makeService(t, { ollamaFetch: async () => { throw new Error('Ollama unavailable'); } });
  const travelerBank = bank();
  const session = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena', 'Ravi'] }).session;
  const note = await service.appendMessage({ bank: travelerBank, sessionId: session.sessionId, speaker: 'Maya', body: 'Hyderabad to Bengaluru, 3 travelers, two nights, June 12 to 14, total budget 35000, transfer cap 800, step-free route, accessible room.' });
  const extracted = await service.extract({ bank: travelerBank, sessionId: session.sessionId });
  assert.equal(extracted.manualFallback, true);
  assert.equal(extracted.session.brief.mode, 'manual_fallback');
  const fields = {
    origin: { value: 'Hyderabad', sourceMessageId: note.messageId },
    destination: { value: 'Bengaluru', sourceMessageId: note.messageId },
    partySize: { value: 3, sourceMessageId: note.messageId },
    nights: { value: 2, sourceMessageId: note.messageId },
    dates: { value: 'June 12 to 14', sourceMessageId: note.messageId },
    totalBudgetINR: { value: 35000, sourceMessageId: note.messageId },
    transferCapINR: { value: 800, sourceMessageId: note.messageId },
    stepFree: { value: true, sourceMessageId: note.messageId },
    accessibleHotel: { value: true, sourceMessageId: note.messageId },
  };
  const saved = service.saveBrief({ bank: travelerBank, sessionId: session.sessionId, fields });
  assert.equal(saved.session.status, 'brief_ready');
  assert.equal(saved.session.brief.fields.origin.source.messageId, note.messageId);
  const planned = await service.plan({ bank: travelerBank, sessionId: session.sessionId, useMemory: false });
  const blocked = service.replace({ bank: travelerBank, sessionId: session.sessionId, kind: 'outbound', optionId: 'out-flight' });
  assert.equal(blocked.session.plan.match, false);
  assert.match(blocked.session.plan.explanation, /not enough seats/i);
  assert.throws(() => service.approve({ bank: travelerBank, sessionId: session.sessionId, reviewed: true }), /eligible plan/i);
  assert.ok(planned.session.plan);
});

test('a reviewed hotel simulation returns one persisted duplicate-safe receipt', async t => {
  const service = makeService(t, { ollamaFetch: scriptedOllama(messages => scenarioClaims(messages)) });
  const travelerBank = bank();
  const session = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  await addScenario(service, travelerBank, session.sessionId);
  await service.extract({ bank: travelerBank, sessionId: session.sessionId });
  const planned = await service.plan({ bank: travelerBank, sessionId: session.sessionId, useMemory: false });
  assert.throws(() => service.reserve({ bank: travelerBank, sessionId: session.sessionId }), /approve/i);
  service.approve({ bank: travelerBank, sessionId: session.sessionId, reviewed: true });
  const first = service.reserve({ bank: travelerBank, sessionId: session.sessionId });
  const second = service.reserve({ bank: travelerBank, sessionId: session.sessionId });
  assert.equal(first.reservation.type, 'SIMULATED_HOTEL_RESERVATION');
  assert.match(first.reservation.reference, /^SIM-HOTEL-/);
  assert.equal(first.reservation.reference, second.reservation.reference);
  assert.equal(second.duplicate, true);
  assert.match(first.reservation.message, /No supplier was contacted/);
  assert.equal(planned.session.plan.items.find(item => item.kind === 'hotel').name, 'Garden Stay · step-free room');
});

test('fresh sessions share a stable traveler ID but remain isolated from another traveler', t => {
  const service = makeService(t);
  const travelerBank = bank();
  const first = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena'] }).session;
  const second = service.create({ bank: travelerBank, participants: ['Maya', 'Dev', 'Leena', 'Ravi'] }).session;
  const isolated = service.create({ bank: bank(), participants: ['Asha', 'Kiran', 'Noor'] }).session;
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(first.travelerId, second.travelerId);
  assert.notEqual(first.travelerId, isolated.travelerId);
  assert.equal(service.open({ bank: travelerBank }).session.sessionId, second.sessionId);
  assert.equal(service.open({ bank: isolated.travelerId }).session.sessionId, isolated.sessionId);
});
