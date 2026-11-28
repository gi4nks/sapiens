import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const consumerRoot=resolve(process.argv[2] || '../consumer');
const {SapiensClient}=await import(pathToFileURL(resolve(consumerRoot,'apps/agent/src/sapiens-client.ts')).href);
import {buildApp} from '../dist/app.js';
const current={id:'11111111-1111-4111-8111-111111111111',content:'Synthetic current preference',kind:'preference',horizon:'long',topic:'test',confidence:1,scope:'personal',status:'confirmed',validFrom:'2020-01-01T00:00:00Z',createdAt:'2020-01-01T00:00:00Z',source:{type:'user_input',client:'synthetic'}};
const calls=[];
const app=buildApp({repository:{authenticate:async()=>({client:'synthetic',scopes:['memory:read:personal','memory:read:project:a']}),search:async()=>[],recent:async(limit,scopes)=>{assert.deepEqual(scopes,['personal']);return [current,{...current,id:'future',validFrom:'2099-01-01T00:00:00Z'},{...current,id:'other',scope:'project:a'}]},list:async()=>{throw Error('unsafe administrative listing')}}});
const client=new SapiensClient({baseUrl:'http://synthetic.invalid',token:'synthetic',scope:'personal',clientId:'consumerd',fetcher:async(url,init)=>{calls.push({path:new URL(url).pathname,body:JSON.parse(init.body)});const response=await app.inject({method:init.method,url:new URL(url).pathname,headers:init.headers,payload:JSON.parse(init.body)});return new Response(response.body,{status:response.statusCode,headers:{'content-type':'application/json'}})}});
try {const ctx=await client.context('no match','owner');assert.match(ctx,/Synthetic current preference/);assert.doesNotMatch(ctx,/memory:future|memory:other/);assert.equal(calls.length,1);assert.equal(calls[0].body.fallback,'recent');const rows=await client.search('all');assert.equal(calls[1].body.mode,'recent');assert.deepEqual(rows.map(x=>x.id),[current.id]);console.log('Consumer client -> real Fastify route: scope, fallback, current filtering and broad-query mode passed (repository synthetic).');} finally{await app.close()}
