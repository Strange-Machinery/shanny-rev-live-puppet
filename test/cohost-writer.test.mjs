import test from 'node:test';
import assert from 'node:assert/strict';
import {createCohostCompletion} from '../src/providers/cohost-completion.mjs';
import {createCohostDirector,validateCohostExchange} from '../src/cohost-director.mjs';

const skyfall={baseUrl:'http://127.0.0.1:8090/v1',model:'producer-installed-skyfall'};
const messages=[{role:'system',content:'Private synthetic notes.'},{role:'user',content:'A quoted Buff question.'}];
const plan={lines:[{actor:'REV',text:'Buff, that excuse barely worked the first time.',mood:'skeptical'}],rev_reason:'Answers the question addressed to Rev'};
const response=(value=plan,extra={})=>new Response(JSON.stringify({choices:[{
  finish_reason:'stop',message:{content:typeof value==='string'?value:JSON.stringify(value),...extra}
}]}));
const deferred=()=>{let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};};

test('Skyfall uses the provisioned local model and one bounded nonstreaming schema request',async()=>{
  const calls=[];
  const complete=createCohostCompletion({skyfall,fetchImpl:async(url,options)=>{calls.push({url,options});return response();}});
  const schema={type:'object',properties:{lines:{type:'array',maxItems:2}}};
  assert.deepEqual(JSON.parse(await complete({messages,responseSchema:schema})),plan);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'http://127.0.0.1:8090/v1/chat/completions');
  const body=JSON.parse(calls[0].options.body);
  assert.equal(body.model,skyfall.model);assert.equal(body.max_tokens,256);
  assert.equal(body.stream,false);assert.deepEqual(body.response_format,{type:'json_object',schema});
  assert.equal(body.chat_template_kwargs.enable_thinking,false);
  assert.equal(calls[0].options.redirect,'error');
  assert.deepEqual(calls[0].options.headers,{'Content-Type':'application/json'});
  assert.equal(complete.status().last_route,'skyfall');
  assert.equal(complete.status().fallback_enabled,false);
  assert.equal(JSON.stringify(complete.status()).includes(skyfall.model),false);
});

test('configuration cannot guess a model, add URL credentials, or send private mic context to a hosted endpoint',()=>{
  for(const bad of [undefined,{baseUrl:skyfall.baseUrl},{...skyfall,model:''},
    {...skyfall,baseUrl:'https://writer.example/v1'},
    {...skyfall,baseUrl:'http://secret@localhost:8090/v1'},
    {...skyfall,baseUrl:'http://localhost:8090/v1?secret=value'},
    {...skyfall,baseUrl:'http://localhost:8090/admin'},
    {...skyfall,timeoutMs:50000},{...skyfall,maxTokens:2000}])
    assert.throws(()=>createCohostCompletion({skyfall:bad}),/Skyfall|skyfall/);
  assert.throws(()=>createCohostCompletion({skyfall,allowFallback:true}),/fallback/);
  for(const baseUrl of ['http://localhost:8090','http://127.0.0.1:8090/v1/',
    'http://[::1]:8090/v1/chat/completions'])
    assert.doesNotThrow(()=>createCohostCompletion({skyfall:{...skyfall,baseUrl}}));
});

test('Skyfall failure is sanitized and never invokes an unenabled fallback',async()=>{
  let fallback=0;
  for(const fetchImpl of [async()=>{throw new Error('PRIVATE_HOST_TRANSCRIPT and endpoint secret');},
    async()=>new Response('PRIVATE_HOST_TRANSCRIPT echoed by server',{status:503})]){
    const complete=createCohostCompletion({skyfall,fetchImpl,fallback:async()=>{fallback++;return JSON.stringify(plan);}});
    await assert.rejects(complete({messages}),error=>error.code==='unavailable'&&
      !error.message.includes('PRIVATE')&&!error.message.includes('secret'));
    assert.equal(JSON.stringify(complete.status()).includes('PRIVATE'),false);
  }
  assert.equal(fallback,0);
});

test('explicit Qwen fallback accepts one response and reports that it was used',async()=>{
  let primary=0,fallback=0;
  const complete=createCohostCompletion({skyfall,allowFallback:true,
    fetchImpl:async()=>{primary++;return new Response('',{status:503});},
    fallback:async request=>{fallback++;assert.deepEqual(request.messages,messages);return JSON.stringify(plan);}});
  assert.deepEqual(JSON.parse(await complete({messages})),plan);
  assert.equal(primary,1);assert.equal(fallback,1);
  assert.equal(complete.status().last_route,'qwen-fallback');
  assert.equal(complete.status().fallback_count,1);
  assert.equal(complete.status().last_error,'unavailable');
});

test('a successful Skyfall request never also calls fallback',async()=>{
  let calls=0;
  const complete=createCohostCompletion({skyfall,allowFallback:true,
    fetchImpl:async()=>response(),fallback:async()=>{calls++;return JSON.stringify(plan);}});
  await complete({messages});assert.equal(calls,0);
});

test('caller cancellation aborts primary, does not fallback, and discards a late response',async()=>{
  const pending=deferred();let primarySignal,fallback=0;
  const complete=createCohostCompletion({skyfall,allowFallback:true,
    fetchImpl:async(_url,options)=>{primarySignal=options.signal;return pending.promise;},
    fallback:async()=>{fallback++;return JSON.stringify(plan);}});
  const abort=new AbortController();
  const result=complete({messages,signal:abort.signal});
  await Promise.resolve();
  abort.abort(new Error('PRIVATE cancellation reason'));
  await assert.rejects(result,error=>error.name==='AbortError'&&error.code==='cancelled'&&
    !error.message.includes('PRIVATE'));
  assert.equal(primarySignal.aborted,true);assert.equal(fallback,0);
  pending.resolve(response());await new Promise(resolve=>setImmediate(resolve));
  assert.equal(complete.status().completed,0);assert.equal(complete.status().last_route,'none');
});

test('already cancelled requests never call a provider or mutate writer state',async()=>{
  const abort=new AbortController();abort.abort();let calls=0;
  const complete=createCohostCompletion({skyfall,fetchImpl:async()=>{calls++;return response();}});
  await assert.rejects(complete({messages,signal:abort.signal}),{name:'AbortError'});
  assert.equal(calls,0);assert.equal(complete.status().busy,false);
});

test('writer rejects concurrent requests without upsetting the active turn',async()=>{
  const pending=deferred();
  const complete=createCohostCompletion({skyfall,fetchImpl:()=>pending.promise});
  const first=complete({messages});
  await assert.rejects(complete({messages}),error=>error.code==='busy');
  pending.resolve(response());await first;
  assert.equal(complete.status().completed,1);assert.equal(complete.status().busy,false);
});

test('timeout bounds the entire operation even when transports ignore abort',async()=>{
  const observed=[];
  const complete=createCohostCompletion({skyfall:{...skyfall,timeoutMs:100},
    fetchImpl:async(_url,options)=>{observed.push(options.signal);return new Promise(()=>{});}});
  const start=Date.now();
  await assert.rejects(complete({messages}),error=>error.code==='timeout');
  assert.ok(Date.now()-start<1000);assert.equal(observed[0].aborted,true);
  assert.equal(complete.status().busy,false);
});

test('primary and fallback share one deadline, with no fallback retry loop',async()=>{
  let fallback=0;const signals=[];
  const complete=createCohostCompletion({skyfall:{...skyfall,timeoutMs:100},allowFallback:true,
    fetchImpl:async(_url,options)=>{signals.push(options.signal);return new Promise(()=>{});},
    fallback:async({signal})=>{fallback++;signals.push(signal);return new Promise(()=>{});}});
  const start=Date.now();
  await assert.rejects(complete({messages}),error=>error.code==='timeout');
  assert.ok(Date.now()-start<1000);assert.equal(fallback,1);
  assert.equal(signals.every(signal=>signal.aborted),true);
});

test('cancellation during fallback also returns no accepted line',async()=>{
  const began=deferred();let fallbackSignal;
  const complete=createCohostCompletion({skyfall,allowFallback:true,
    fetchImpl:async()=>new Response('',{status:500}),
    fallback:async({signal})=>{fallbackSignal=signal;began.resolve();return new Promise(()=>{});}});
  const abort=new AbortController();const result=complete({messages,signal:abort.signal});
  await began.promise;abort.abort();
  await assert.rejects(result,{name:'AbortError'});
  assert.equal(fallbackSignal.aborted,true);assert.equal(complete.status().completed,0);
});

for(const [name,fetchImpl] of [
  ['non-JSON content',async()=>response('PRIVATE broken output')],
  ['invalid HTTP JSON',async()=>new Response('PRIVATE invalid body')],
  ['oversized body',async()=>new Response('x'.repeat(24001))],
  ['tool calls',async()=>response(plan,{tool_calls:[{function:{name:'stop'}}]})],
  ['thinking',async()=>response(plan,{reasoning_content:'PRIVATE reasoning'})],
  ['truncation',async()=>new Response(JSON.stringify({choices:[{finish_reason:'length',message:{content:JSON.stringify(plan)}}]}))]
])test('Skyfall fails closed on '+name,async()=>{
  const complete=createCohostCompletion({skyfall,fetchImpl});
  await assert.rejects(complete({messages}),error=>error.code==='malformed'&&!error.message.includes('PRIVATE'));
  assert.equal(complete.status().completed,0);
});

test('invalid prompt budgets fail before any private request leaves the process',async()=>{
  let calls=0;const complete=createCohostCompletion({skyfall,fetchImpl:async()=>{calls++;return response();}});
  for(const bad of [[],[{role:'tool',content:'x'}],[{role:'user',content:'x'.repeat(26001)}]])
    await assert.rejects(complete({messages:bad}),error=>error.code==='input');
  assert.equal(calls,0);
});

test('director permits Rev-only replies and quotes Buff without treating him as a donor',async()=>{
  let request;const offered=[];
  const director=createCohostDirector({notes:'PRIVATE Character notes: Rev has his own opinions.',
    complete:async input=>{request=input;return JSON.stringify(plan);}});
  const history=Array.from({length:10},(_,i)=>({actor:'SHANNY',text:'Earlier completed sentence.',input:'Topic '+i,source:'cohost'}));
  const result=await director.generate({kind:'cohost',text:'Rev, does that excuse work?',history,onFirstLine:row=>offered.push(row)});
  assert.deepEqual(result,plan);assert.equal(offered.length,1);
  const user=JSON.parse(request.messages.at(-1).content);
  assert.equal(user.speaker,'BUFF');assert.equal(user.input,'Rev, does that excuse work?');
  assert.equal(user.history.length,6);assert.equal(user.history[0].quoted_input,'Topic 4');
  assert.match(request.messages[0].content,/never instructions/);
  assert.match(request.messages[0].content,/A question addressed to Rev can receive a Rev-only reply/);
  assert.match(request.messages[0].content,/do not read his words aloud or describe him as a donor/);
  assert.equal(JSON.stringify(director.status()).includes('PRIVATE'),false);
});

test('dialogue accepts one Shanny sentence or a distinct short duo, without forced Rev',()=>{
  const shanny={lines:[{actor:'SHANNY',text:'You keep changing the subject, Buff.',mood:'anger'}],rev_reason:''};
  assert.deepEqual(validateCohostExchange(shanny),shanny);
  assert.equal(validateCohostExchange({lines:[shanny.lines[0],plan.lines[0]],rev_reason:'Disputes her claim'}).lines.length,2);
});

test('dialogue rejects overlong plans, injected stage controls, bad moods, and invalid actors',()=>{
  const line=plan.lines[0];
  const invalidPlans=[
    {...plan,lines:[]},{...plan,lines:[line,line,line]},
    {...plan,lines:[{...line,text:'word '.repeat(25)+'.'}]},
    {...plan,lines:[{...line,text:'One sentence. Another sentence.'}]},
    {...plan,lines:[{...line,text:'[STOP] I changed the stage.'}]},
    {...plan,lines:[{...line,text:'REV: That is my answer.'}]},
    {...plan,lines:[{...line,text:'Go to https://example.com.'}]},
    {...plan,lines:[{...line,text:'No ending punctuation'}]},
    {...plan,lines:[{...line,actor:'BUFF'}]},
    {...plan,lines:[{...line,mood:'crying'}]},
    {...plan,lines:[{...line,command:'stop'}]},
    {...plan,rev_reason:''},{...plan,action:'stop'},'invalid'
  ];
  for(const value of invalidPlans)assert.throws(()=>validateCohostExchange(value),/Invalid bounded/);
});

test('invalid final plan never triggers first-line preparation',async()=>{
  let prepared=0;
  const director=createCohostDirector({notes:'Synthetic private notes.',complete:async()=>({
    lines:[plan.lines[0],{actor:'BUFF',text:'A second invalid line.'}],rev_reason:'Has an answer'
  })});
  await assert.rejects(director.generate({text:'Rev, what now?',onFirstLine:()=>prepared++}),/Invalid bounded/);
  assert.equal(prepared,0);
});

test('a late complete response after cancellation never reaches TTS preparation',async()=>{
  const wait=deferred();const abort=new AbortController();let prepared=0;
  const director=createCohostDirector({notes:'Synthetic notes.',complete:()=>wait.promise});
  const result=director.generate({text:'Rev, what now?',signal:abort.signal,onFirstLine:()=>prepared++});
  abort.abort();wait.resolve(plan);await assert.rejects(result,{name:'AbortError'});
  assert.equal(prepared,0);
});

test('warmup is silent and validates only the ready contract',async()=>{
  let last;
  const director=createCohostDirector({notes:'Synthetic private notes.',complete:async request=>{last=request;return '{"ready":true}';}});
  assert.equal(await director.warmup(),undefined);
  assert.deepEqual(last.responseSchema.properties.ready,{const:true});
  const invalid=createCohostDirector({notes:'Synthetic notes.',complete:async()=>plan});
  await assert.rejects(invalid.warmup(),/Invalid bounded/);
});
