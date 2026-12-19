import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {decide, makeServer, memoryClient} from './trip-replay.mjs';
const defaults={budget:1000, stepFree:true,minBuffer:10};
test('memory changes the ranking without bypassing hard constraints',()=>{
  assert.equal(decide(defaults).recommendation.id,'express');
  const memories=[{text:'The traveler confirmed a minimum transfer buffer of 30 minutes.'}];
  assert.equal(decide({...defaults,memories}).recommendation.id,'city');
  assert.equal(decide({...defaults,budget:600,memories}).recommendation,null);
  assert.equal(decide({...defaults,stepFree:false,memories}).recommendation.id,'steps');
  assert.equal(decide({...defaults,minBuffer:40,memories}).recommendation,null);
});
test('conflicting or irrelevant recall does not make up a preference',()=>{
  assert.equal(decide({...defaults,memories:[{text:'Taxi took 30 minutes.'}]}).remembered,null);
  const output=decide({...defaults,memories:[{text:'Minimum buffer is 30 minutes.'},{text:'Minimum buffer is 10 minutes.'}]});
  assert.equal(output.conflict,true);
  assert.equal(output.remembered,null);
});
test('HTTP integration verifies retain/recall/reflect, correction, and separate banks',async(t)=>{
  const documents=new Map(), calls=[];
  const client=memoryClient({HINDSIGHT_URL:'http://127.0.0.1:8888'},async(url,init)=>{
    const parts=new URL(url).pathname.split('/'), bank=parts[4], path=parts.slice(5).join('/'), body=JSON.parse(init.body);
    calls.push(path);
    assert.equal(init.method,'POST');
    if(path==='memories'){
      assert.equal(body.async,false);assert.equal(body.items[0].document_id,'confirmed-transfer-preference');
      documents.set(bank,body.items[0].content);return Response.json({success:true});
    }
    if(path==='reflect')return Response.json({text:documents.get(bank)??'Nothing saved'});
    assert.equal(path,'memories/recall');assert.match(body.query,/transfer buffer/);
    return Response.json({results:documents.has(bank)?[{id:'test',text:documents.get(bank)}]:[]});
  });
  const server=makeServer(client);
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const bank='trip-replay-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const post=async(path,data)=>{const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bank,...data})});assert.equal(r.status,200);return r.json();};
  assert.match(await fetch(base).then(r=>r.text()),/Trip Replay/);
  const plan=(useMemory,extra={})=>post('/plan',{...defaults,useMemory,...extra});
  assert.equal((await plan(false)).recommendation.id,'express');assert.equal(calls.length,0);
  await post('/retain',{minutes:30,confirmed:true,consent:true});
  assert.equal((await plan(true)).recommendation.id,'city');
  assert.match((await post('/reflect',{})).summary,/30 minutes/);
  assert.equal((await plan(true,{bank:'trip-replay-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'})).remembered,null);
  await post('/retain',{minutes:10,confirmed:true,consent:true});
  assert.equal((await plan(true)).recommendation.id,'express');
  assert.equal((await plan(true)).remembered,10);
});
test('provider error is reported, not silently simulated',async()=>{
  const client=memoryClient({HINDSIGHT_URL:'http://127.0.0.1:8888'},async()=>new Response('',{status:401}));
  await assert.rejects(client('bank','recall',{query:'test'}),/HTTP 401/);
});

test('memory writes require explicit consent and use only the normalized preference',async t=>{
  let calls=0;
  const server=makeServer(async(_bank,_operation,payload)=>{calls++;assert.equal(payload.items[0].content,'The traveler confirmed a minimum transfer buffer of 35 minutes after reviewing an incident lesson.');assert.equal(JSON.stringify(payload).includes('onward train'),false);return {success:true};});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const request=async data=>fetch(base+'/retain',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bank:'trip-replay-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',minutes:35,confirmed:true,...data})});
  assert.equal((await request({consent:false})).status,400);assert.equal(calls,0);
  assert.equal((await request({consent:true,note:'We missed an onward train after a tight connection.'})).status,200);assert.equal(calls,1);
});

test('memory endpoint rejects remote Hindsight origins',()=>{
  assert.throws(()=>memoryClient({HINDSIGHT_URL:'https://example.invalid'}),/loopback HTTP/);
});

test('incident drafting ignores a failed duration and flags ambiguity', async()=>{
  const {draftLesson}=await import('./trip-replay.mjs');
  assert.deepEqual(draftLesson('We missed the train after 15 minutes. Next time, leave at least 35 minutes.'),{minutes:35,found:true});
  assert.deepEqual(draftLesson('We missed the train in 15 minutes.'),{minutes:null,found:false});
  assert.deepEqual(draftLesson('Allow 25 minutes or at least 35 minutes.'),{minutes:null,found:false});
});
