import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createGroupTripService} from './trip-replay-group.mjs';

export const options = [
  {id:'express', name:'Airport express', minutes:15, price:450, stepFree:true},
  {id:'city', name:'City shuttle', minutes:35, price:650, stepFree:true},
  {id:'steps', name:'Station footbridge and shuttle', minutes:30, price:300, stepFree:false},
  {id:'cab', name:'Accessible cab', minutes:55, price:1250, stepFree:true},
];
export const itineraries = {
  hyderabad: options,
  bengaluru: [
    {id:'metro',name:'Metro connection',minutes:20,price:380,stepFree:true},
    {id:'airport-bus',name:'Airport bus connection',minutes:45,price:720,stepFree:true},
    {id:'walk-transfer',name:'Footbridge transfer',minutes:38,price:290,stepFree:false},
    {id:'prebooked-taxi',name:'Prebooked taxi',minutes:60,price:1450,stepFree:true},
  ],
};
export function draftLesson(note) {
  if (typeof note !== 'string' || note.trim().length < 12 || note.length > 600) return null;
  const matches = [...note.matchAll(/(?:at least|minimum(?:\s+(?:transfer|connection|layover|buffer|time)){0,3}(?:\s+of)?|(?:use|allow|leave|prefer|need)(?:\s+a)?)[\s:]+(\d{1,3})\s*[- ]?\s*(?:minutes?|mins?)\b/gi)]
    .map(match=>Number(match[1])).filter(value=>value>=5&&value<=180);
  const values=[...new Set(matches)];
  return values.length===1 ? {minutes:values[0],found:true} : {minutes:null,found:false};
}
const origin = (env) => env.HINDSIGHT_URL || 'http://127.0.0.1:8888';
export function memoryClient(env=process.env, request=fetch) {
  const url = new URL(origin(env));
  if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw Error('This demo only connects to Hindsight on loopback HTTP.');
  const prefix = url.href.replace(/\/+$/,'').replace(/\/v1\/default$/,'')+'/v1/default/banks/';
  return async (bank, operation, payload) => {
    const suffix = {retain:'/memories', recall:'/memories/recall', reflect:'/reflect'}[operation];
    const headers={'Content-Type':'application/json'};
    if (env.HINDSIGHT_API_KEY) headers.Authorization='Bearer '+env.HINDSIGHT_API_KEY;
    let res;
    try {res=await request(prefix+encodeURIComponent(bank)+suffix,{method:'POST', headers, body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(operation==='reflect'?90000:15000)});}
    catch {throw Error('Memory service is unreachable or timed out. Check the URL and server.');}
    if (res.status === 404 && operation === 'recall') {
      const missing = await res.clone().json().catch(() => null);
      if (missing?.detail === "Bank '" + bank + "' not found") return {results:[]};
    }
    if (!res.ok) throw Error('Memory service returned HTTP '+res.status+'. Check the API key, permissions, and server logs.');
    try {return await res.json();} catch {throw Error('Memory service returned an invalid response.');}
  };
}
function integer(n, min, max) {return Number.isInteger(n) && n>=min && n<=max;}
export function decide({budget, stepFree, minBuffer, memories=[], itinerary='hyderabad'}) {
  const buffers=new Set(memories.flatMap(v=>typeof v?.text==='string'?
    [...v.text.matchAll(/(?:minimum|at least|prefers?)[^.]{0,65}?\b(\d{1,3})\s*[- ]?\s*minutes?\b/gi)].map(m=>Number(m[1])).filter(n=>integer(n,5,180)):[]));
  const remembered= buffers.size===1 ? [...buffers][0] : null;
  const floor=Math.max(minBuffer, remembered??0);
  const ranked=itineraries[itinerary].map(x=>({...x, reasons:[
    ...(x.price>budget?['Over budget']:[]),
    ...(stepFree&&!x.stepFree?['Not step-free']:[]),
    ...(x.minutes<floor?['Below '+floor+' min transfer buffer']:[]),
  ]})).sort((a,b)=>a.price-b.price);
  return {recommendation:ranked.find(x=>!x.reasons.length)??null, options:ranked, remembered, conflict:buffers.size>1, floor};
}
export function makeServer(call=memoryClient(), config={}) {
  const ui=readFile(new URL('./trip-replay.html',import.meta.url));
  const group=createGroupTripService({databasePath:config.databasePath||':memory:',memoryCall:call,ollamaFetch:config.ollamaFetch||fetch,model:config.model});
  const server=http.createServer(async (req,res)=>{
    const host=req.headers.host??'';
    const json=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
    if (!/^127\.0\.0\.1:\d+$/.test(host)) return json(403,{error:'Use the loopback address printed by the server.'});
    if(req.method==='GET'&&req.url==='/') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY'});res.end(await ui);return;
    }
    const groupRoutes=['/group/session','/group/state','/group/message','/group/extract','/group/brief','/group/plan','/group/replace','/group/approve','/group/reserve'];
    if(req.method!=='POST'||!['/retain','/plan','/reflect',...groupRoutes].includes(req.url)) return json(404,{error:'Not found'});
    if(req.headers.origin&&req.headers.origin!=='http://'+host) return json(403,{error:'Origin not allowed'});
    if(!/^application\/json\b/i.test(req.headers['content-type']??'')) return json(415,{error:'Expected JSON'});
    let input;
    try {let body=''; for await(const chunk of req){body+=chunk;if(body.length>16000)return json(413,{error:'Request too large'});} input=JSON.parse(body);}
    catch{return json(400,{error:'Invalid JSON'});}
    if(!input||!/^trip-replay-[a-f0-9-]{36}$/.test(input.bank??'')) return json(400,{error:'Missing or invalid demo bank'});
    try {
      if(req.url==='/retain'){
        if(input.action==='draft'){
          const draft=draftLesson(input.note);
          if(!draft) return json(400,{error:'Enter a sample incident note between 12 and 600 characters.'});
          return json(200,draft);
        }
        if(!integer(input.minutes,5,180)||input.confirmed!==true||input.consent!==true) return json(400,{error:'Review the lesson and explicitly consent before saving a transfer buffer from 5 to 180 minutes.'});
        const result=await call(input.bank,'retain',{async:false,items:[{document_id:'confirmed-transfer-preference',content:'The traveler confirmed a minimum transfer buffer of '+input.minutes+' minutes after reviewing an incident lesson.',context:'Confirmed persistent preference for trip recovery'}]});
        if(result?.success===false) throw Error('Memory service did not save the outcome.');
        const memoryId=result?.results?.[0]?.id??result?.items?.[0]?.id??null;
        const source=group.recordPreference({bank:input.bank,minutes:input.minutes,memoryId});
        return json(200,{saved:input.minutes,source:{label:source.source_label,revision:source.revision,memoryId:source.memory_id}});
      }
      if(groupRoutes.includes(req.url)) {
        let result;
        if(req.url==='/group/session') result=input.action==='create'?group.create(input):group.open(input);
        else if(req.url==='/group/state') result=group.state(input);
        else if(req.url==='/group/message') result=group.appendMessage(input);
        else if(req.url==='/group/extract') result=await group.extract(input);
        else if(req.url==='/group/brief') result=group.saveBrief(input);
        else if(req.url==='/group/plan') result=await group.plan(input);
        else if(req.url==='/group/replace') result=group.replace(input);
        else if(req.url==='/group/approve') result=group.approve(input);
        else if(req.url==='/group/reserve') result=group.reserve(input);
        return json(200,result);
      }
      if(req.url==='/reflect'){
        const recalled=await call(input.bank,'recall',{query:'What minimum transfer buffer in minutes did the traveler confirm?',budget:'low'});
        if(!Array.isArray(recalled.results)) throw Error('Memory service response did not contain recall results.');
        const {remembered,conflict}=decide({budget:100000,stepFree:false,minBuffer:0,memories:recalled.results});
        if(remembered===null) return json(200,{summary:conflict?'Conflicting saved preferences. Ask the traveler to confirm.':'No confirmed preference found in saved memory.',source:'Verified recall'});
        const result=await call(input.bank,'reflect',{query:'Verified Hindsight recall for this synthetic traveler: the currently confirmed minimum transfer buffer is '+remembered+' minutes. Restate only this confirmed minimum in one short sentence. Include the number as digits followed by minutes. Do not add facts.',budget:'low',max_tokens:120});
        const summary=result.text??result.answer;
        const mentioned=typeof summary==='string' ? [...summary.matchAll(/\b(\d+)\s*[- ]?\s*minutes?\b/gi)].map(x=>Number(x[1])) : [];
        if(!mentioned.length||mentioned.some(value=>value!==remembered)) throw Error('AI reflection could not verify the recalled number. The trip plan still uses verified recall.');
        return json(200,{summary,source:'AI memory summary'});
      }
      if(req.url==='/plan') {
        const {budget,stepFree,minBuffer,useMemory,itinerary='hyderabad'}=input;
        if(!Object.hasOwn(itineraries,itinerary)||!integer(budget,0,100000)||!integer(minBuffer,0,180)||typeof stepFree!=='boolean'||typeof useMemory!=='boolean') return json(400,{error:'Check the trip inputs'});
        const result=useMemory?await call(input.bank,'recall',{query:'What minimum transfer buffer in minutes did the traveler confirm following a missed connection or correction?',budget:'low'}):{results:[]};
        if(!Array.isArray(result.results)) throw Error('Memory service response did not contain recall results.');
        const memories=result.results.slice(0,8).map(m=>({id:m?.id??null,text:String(m?.text??'').slice(0,1200)}));
        return json(200,{...decide({budget,stepFree,minBuffer,memories,itinerary}),memories,itinerary,memoryMode:useMemory?'Memory on':'Memory off'});
      }
    } catch(err){
      const message=String(err?.message||'The preview is temporarily unavailable.');
      const status=message.includes('unreachable')||message.includes('Hindsight')||message.includes('Ollama')?502:400;
      return json(status,{error:message});
    }
  });
  server.on('close',()=>{try{group.close();}catch{}});
  return server;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const port=Number(process.env.TRIP_REPLAY_PORT||8770);
  const databasePath=process.env.TRIP_REPLAY_GROUP_DB||fileURLToPath(new URL('./data/trip-replay-group.sqlite3',import.meta.url));
  makeServer(memoryClient(),{databasePath}).listen(port,'127.0.0.1',()=>console.log('Trip Replay: http://127.0.0.1:'+port));
}
