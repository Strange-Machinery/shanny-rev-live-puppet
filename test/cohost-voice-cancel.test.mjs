import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createLiveServer} from '../src/live-server.mjs';
import {mockSpeechWav} from '../src/wav.mjs';

async function until(predicate) {
  const deadline=Date.now()+3000;
  while(Date.now()<deadline) {
    if(await predicate())return;
    await delay(5);
  }
  throw new Error('Voice cancellation condition not reached');
}

async function harness(provider) {
  const token='cohost-cancellation-test-only';
  const server=createLiveServer({provider,token,port:0});
  const {port}=await server.start();
  async function request(path,body) {
    const response=await fetch('http://127.0.0.1:'+port+path,{
      method:body===undefined?'GET':'POST',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)})
    });
    return {status:response.status,body:await response.json()};
  }
  const speak=async text=>{
    const result=await request('/v1/speak',{actor:'SHANNY',text,prepare_only:true});
    assert.equal(result.status,202);
    return result.body.request_id;
  };
  return {server,request,speak};
}

test('human interruption aborts a cooperative voice request and a new scoped turn can proceed',async()=>{
  const calls=[];
  const provider={generate:request=>new Promise((resolve,reject)=>{
    calls.push({...request,finish:()=>resolve(mockSpeechWav('New cohost line.'))});
    request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});
  })};
  const f=await harness(provider);
  try {
    const stale=await f.speak('Interrupted cohost line.');
    await until(()=>calls.length===1);
    const panic=await f.request('/v1/panic',{});
    assert.equal(panic.status,200);
    assert.equal(calls[0].signal.aborted,true);
    await until(()=>f.server.activeRequestId===null);
    assert.equal((await f.request('/v1/status')).body.muted,true,
      'cancelling generation must never rearm the voice gateway');

    const scope=(await f.request('/v1/status')).body;
    assert.equal((await f.request('/v1/resume',{
      session_id:scope.session_id,epoch:scope.epoch
    })).status,200);
    const fresh=await f.speak('New cohost line.');
    await until(()=>calls.length===2);
    assert.equal(calls[1].signal.aborted,false);
    assert.equal(f.server.activeRequestId,fresh);
    calls[1].finish();
    await until(()=>f.server.activeRequestId===null);
    const events=(await f.request('/v1/events')).body.events;
    assert.deepEqual(events.filter(e=>e.type==='speech.prepared').map(e=>e.id),[fresh]);
    assert.equal(events.some(e=>e.id===stale&&e.type==='speech.failed'),false,
      'intentional cancellation is not a new voice failure');
    assert.equal((await f.request('/v1/release',{
      id:stale,session_id:scope.session_id,epoch:scope.epoch
    })).status,409);
    const metrics=(await f.request('/v1/metrics')).body;
    assert.equal(metrics.cancelled,1);
    assert.equal(metrics.failed,0);
  } finally {await f.server.close();}
});

test('a provider that ignores abort retains its serial slot and cannot publish stale audio',async()=>{
  const calls=[];
  const provider={generate:request=>new Promise(resolve=>{
    calls.push({...request,finish:()=>resolve(mockSpeechWav('Bounded test audio.'))});
  }),close:async()=>{for(const call of calls)call.finish();}};
  const f=await harness(provider);
  try {
    const old=await f.speak('Already synthesizing.');
    await f.speak('Old queued second actor.');
    await f.request('/v1/panic',{});
    assert.equal(calls[0].signal.aborted,true);
    await f.request('/v1/resume',{});
    const fresh=await f.speak('The next human turn.');
    await delay(25);
    assert.equal(calls.length,1,'resident single-worker TTS must never overlap requests');
    assert.equal(f.server.activeRequestId,old);
    calls[0].finish();
    await until(()=>calls.length===2);
    assert.equal(calls[1].id,fresh,'the cancelled queued line must not start');
    assert.equal(f.server.activeRequestId,fresh,
      'settling the stale request must not clear the new request owner');
    assert.equal(calls[1].signal.aborted,false);
    assert.equal((await f.request('/v1/status')).body.muted,false);
    calls[1].finish();
    await until(()=>f.server.activeRequestId===null);
    const events=(await f.request('/v1/events')).body.events;
    assert.deepEqual(events.filter(e=>e.type==='speech.prepared').map(e=>e.id),[fresh]);
    const metrics=(await f.request('/v1/metrics')).body;
    assert.equal(metrics.cancelled,2,'active and queued cancellations count exactly once');
    assert.equal(metrics.ready,1);
  } finally {await f.server.close();}
});

test('discard cancels only its owned held request without muting or changing the epoch',async()=>{
  const calls=[];
  const provider={generate:request=>new Promise((resolve,reject)=>{
    calls.push({...request,finish:()=>resolve(mockSpeechWav('Still current.'))});
    request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});
  })};
  const f=await harness(provider);
  try {
    const discarded=await f.speak('No longer needed.');
    const scope=(await f.request('/v1/status')).body;
    const next=await f.speak('Still current.');
    assert.equal((await f.request('/v1/discard',{
      id:discarded,session_id:scope.session_id,epoch:scope.epoch
    })).status,200);
    await until(()=>calls.length===2);
    assert.equal(calls[0].signal.aborted,true);
    assert.equal(calls[1].id,next);
    assert.equal(calls[1].signal.aborted,false);
    const status=(await f.request('/v1/status')).body;
    assert.equal(status.epoch,scope.epoch);
    assert.equal(status.muted,false);
    calls[1].finish();
    await until(()=>f.server.activeRequestId===null);
    const events=(await f.request('/v1/events')).body.events;
    assert.deepEqual(events.filter(e=>e.type==='speech.prepared').map(e=>e.id),[next]);
    assert.equal(events.some(e=>e.type==='speech.failed'),false);
  } finally {await f.server.close();}
});

test('closing the gateway aborts its current generation and never starts queued speech',async()=>{
  const calls=[];
  let closed=0;
  const provider={generate:request=>new Promise((resolve,reject)=>{
    calls.push(request);
    request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});
  }),close:async()=>{closed++;}};
  const f=await harness(provider);
  await f.speak('Shutdown during generation.');
  await f.speak('Must never start.');
  await f.server.close();
  assert.equal(calls.length,1);
  assert.equal(calls[0].signal.aborted,true);
  assert.equal(f.server.activeRequestId,null);
  assert.equal(closed,1);
});
