import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {makeServer, memoryClient} from './trip-replay.mjs';

const bank = 'trip-replay-' + randomUUID();
const isolated = 'trip-replay-' + randomUUID();
const call = memoryClient({HINDSIGHT_URL:process.env.HINDSIGHT_URL || 'http://127.0.0.1:8888'});

async function open() {
  const server = makeServer(call).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function post(path, data) {
    const response = await fetch(base + path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    const result = await response.json();
    assert.ok(response.ok, path + ': ' + JSON.stringify(result));
    return result;
  }
  return {post, close: () => new Promise(resolve => server.close(resolve))};
}

const input = {bank, budget:800, stepFree:true, minBuffer:0, useMemory:true};
let app = await open();
try {
  assert.equal((await app.post('/plan',{...input,useMemory:false})).recommendation.id,'express');
  await app.post('/retain',{bank,minutes:30,confirmed:true,consent:true});
  await app.close();
  app = await open(); // new app state; same traveler bank
  const learned = await app.post('/plan',input);
  assert.equal(learned.remembered,30,JSON.stringify(learned.memories));
  assert.equal(learned.recommendation.id,'city');
  assert.ok(learned.memories.some(record=>record.id));
  assert.equal((await app.post('/plan',{...input,bank:isolated})).remembered,null);
  await app.post('/retain',{bank,minutes:10,confirmed:true,consent:true});
  const corrected = await app.post('/plan',input);
  assert.equal(corrected.remembered,10,JSON.stringify(corrected.memories));
  assert.equal(corrected.recommendation.id,'express');
  console.log('Real Hindsight: Airport express -> City shuttle -> Airport express; recall evidence and traveler isolation verified.');
  if (process.argv.includes('--reflect')) {
    const reflection = await app.post('/reflect',{bank});
    assert.match(reflection.summary,/\b10\b|\bten\b/i);
    console.log('Real Hindsight reflection verified:', reflection.summary);
  }

  const note='We missed the onward train after a 15-minute transfer. Next time leave at least 35 minutes.';
  const draft=await app.post('/retain',{bank,action:'draft',note});
  assert.deepEqual(draft,{minutes:35,found:true});
  const onward={...input,itinerary:'bengaluru'};
  assert.equal((await app.post('/plan',onward)).remembered,10,'draft must not write');
  assert.equal((await app.post('/plan',{...onward,useMemory:false})).recommendation.id,'metro');
  await app.post('/retain',{bank,minutes:draft.minutes,confirmed:true,consent:true});
  assert.equal((await app.post('/plan',input)).recommendation.id,'city');
  await app.close();
  app=await open();
  const transferred=await app.post('/plan',onward);
  assert.equal(transferred.remembered,35);
  assert.equal(transferred.recommendation.id,'airport-bus');
  assert.ok(transferred.memories.every(x=>!x.text.includes('onward train')));
  assert.equal((await app.post('/plan',{...onward,budget:600})).recommendation,null);
  assert.equal((await app.post('/plan',{...onward,bank:isolated})).recommendation.id,'metro');
  console.log('Cross-trip incident: 35 min confirmed, new session changed Bengaluru Metro to Airport Bus; draft, budget and isolation passed.');

} finally {
  await app.close();
}

