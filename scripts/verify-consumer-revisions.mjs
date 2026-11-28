import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp } from '../dist/app.js';
import { MemoryRevisionConflict } from '../dist/memory/types.js';
const root=resolve(process.argv[2] || '../consumer');
// Shared Consumer imports initialize a default connection; keep it synthetic too.
process.env.DATABASE_URL=':memory:';
const requireConsumer=createRequire(resolve(root,'apps/agent/package.json'));
const Database=requireConsumer('better-sqlite3');
const shared=await import(pathToFileURL(requireConsumer.resolve('@consumer/shared')).href);
const {SapiensClient}=await import(pathToFileURL(resolve(root,'apps/agent/src/sapiens-client.ts')).href);
const {AgentRunner}=await import(pathToFileURL(resolve(root,'apps/agent/src/runner.ts')).href);
const {createDefaultToolRegistry}=await import(pathToFileURL(resolve(root,'apps/agent/src/registry.ts')).href);
const db=new Database(':memory:');shared.initMemoryTables(db);shared.initAgentTables(db);
const id='11111111-1111-4111-8111-111111111111';
let current={id,revision:1,status:'proposed',scope:'personal',content:'Synthetic reviewed content A',kind:'fact',horizon:'long',topic:'revision',confidence:1,validFrom:'2020-01-01T00:00:00Z',createdAt:'2020-01-01T00:00:00Z',source:{type:'user_input',client:'fixture'}};
const attempts=[];
const app=buildApp({repository:{authenticate:async()=>({client:'consumer-test',scopes:['memory:read:personal','memory:write:personal','memory:approve:personal']}),get:async()=>current,transition:async(_id,status,_actor,_scopes,options)=>{attempts.push(options.expectedRevision);if(options.expectedRevision!==current.revision)throw new MemoryRevisionConflict();current={...current,status,revision:current.revision+1};return current;}}});
const responses=[];
const client=new SapiensClient({baseUrl:'http://synthetic.invalid',token:'synthetic',scope:'personal',clientId:'consumer-test',fetcher:async(url,init)=>{const res=await app.inject({method:init.method,url:new URL(url).pathname,headers:init.headers,...(init.body?{payload:JSON.parse(init.body)}:{})});responses.push(res.statusCode);return new Response(res.body,{status:res.statusCode,headers:{'content-type':'application/json'}});}});
try{
 const observed=await client.get(id);assert.equal(observed.revision,1);
 const registry=createDefaultToolRegistry(db,{sapiens:client});let step=0;
 const runner=new AgentRunner(db,registry,{nextStep:async()=>++step===1?{kind:'tool_call',toolName:'memory_confirm',args:{id,expectedRevision:observed.revision}}:{kind:'final',text:'Approval attempted.'}});
 const paused=await runner.startRun({ownerId:'synthetic-owner',channel:'web',query:'Confirm the reviewed proposal.'});
 assert.equal(paused.status,'waiting_approval');assert.equal(attempts.length,0);
 assert.equal(paused.checkpoint.pendingToolCall.args.expectedRevision,1);
 assert.match(db.prepare('SELECT preview FROM approval_requests WHERE ref_id=?').get(paused.executionId).preview,/revisione 1/);
 current={...current,revision:2,content:'Synthetic replacement B never approved'};
 const resumed=await runner.resumeRun(paused.executionId,{approved:true});
 assert.equal(resumed.status,'completed');assert.deepEqual(attempts,[1]);assert.deepEqual(responses,[200,409]);assert.equal(current.status,'proposed');assert.equal(current.revision,2);
 assert.match(resumed.checkpoint.completedSteps[0].result,/non ha applicato/);
 console.log('Actual Consumer get/client/registry/policy/checkpoint/resume -> Fastify: stale approval refused with409; original observed revision retained; no refresh/retry or activation (repository synthetic).');
}finally{await app.close();db.close();}
