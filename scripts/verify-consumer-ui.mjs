import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const consumerRoot=resolve(process.argv[2] || '../consumer');
const {POST}=await import(pathToFileURL(resolve(consumerRoot,'frontend/app/api/sapiens/route.ts')).href);
import {buildApp} from '../dist/app.js';
import {MemoryRevisionConflict} from '../dist/memory/types.js';
process.env.SAPIENS_URL='http://synthetic.invalid';process.env.SAPIENS_TOKEN='synthetic';
const calls=[];let proposed;
const app=buildApp({repository:{authenticate:async()=>({client:'consumer-ui',scopes:['memory:write:personal','memory:approve:personal']}),propose:async(input)=>{proposed=input;return {...input,id:'11111111-1111-4111-8111-111111111111',status:'proposed',validFrom:new Date().toISOString(),createdAt:new Date().toISOString()}},get:async()=>({id:'11111111-1111-4111-8111-111111111111',revision:1,status:'proposed'}),correct:async(id,patch,_actor,_scopes,options)=>{assert.equal(options.expectedRevision,1);return {id,...patch}},transition:async(_id,_status,_actor,_scopes,options)=>{assert.equal(options.expectedRevision,1);throw new MemoryRevisionConflict()}}});
const originalFetch=globalThis.fetch;
globalThis.fetch=async(url,init)=>{calls.push({url:String(url),method:init.method,headers:new Headers(init.headers),body:JSON.parse(init.body)});const res=await app.inject({method:init.method,url:new URL(url).pathname,headers:init.headers,payload:JSON.parse(init.body)});return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}})};
const request=body=>new Request('http://consumer.invalid/api/sapiens',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
try{
const created=await POST(request({action:'create',content:'Synthetic explicit preference',horizon:'long',kind:'preference',topic:'test'}));assert.equal(created.status,201);assert.equal((await created.json()).status,'proposed');assert.deepEqual(proposed.source,{type:'user_input',reference:'consumer-ui',client:'consumer-ui'});assert.equal(calls[0].url,'http://synthetic.invalid/v1/memories');
const corrected=await POST(request({action:'correct',expectedRevision:1,memoryId:'11111111-1111-4111-8111-111111111111',statement:'Synthetic corrected preference',horizon:'medium'}));assert.equal(corrected.status,200);
assert.equal(calls.at(-1).headers.get('if-match'),'"revision-1"');
const conflict=await POST(request({action:'confirm',id:'11111111-1111-4111-8111-111111111111',expectedRevision:1}));assert.equal(conflict.status,409);assert.equal((await conflict.json()).error,'memory_revision_conflict');
const beforeMissing=calls.length;
assert.equal((await POST(request({action:'confirm',id:'11111111-1111-4111-8111-111111111111'}))).status,428);assert.equal(calls.length,beforeMissing);
const before=calls.length;
for(const body of [{action:'correct',id:'11111111-1111-4111-8111-111111111111',kind:'fact'},{action:'correct',id:'11111111-1111-4111-8111-111111111111',patch:{scope:'other'}},{action:'correct',id:'11111111-1111-4111-8111-111111111111',patch:{}},{action:'unknown'}])assert.equal((await POST(request(body))).status,400);
assert.equal(calls.length,before);console.log('Consumer UI POST -> real Fastify: proposal provenance, observed-revision edits,409forwarding,428missingprecondition,unsupported/empty edits and unknown actions passed (repository synthetic).');
}finally{globalThis.fetch=originalFetch;await app.close();}
