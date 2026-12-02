import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {serveRemotePanel} from '../src/remote-panel.mjs';
import {inspectWav} from '../src/wav.mjs';
import {encodePcmWav} from '../src/remote-web/cohost-mic.js';

const PRIVATE='PRIVATE-HOST-TRANSCRIPT-SENTINEL';
const SECRET_SESSION='private-cohost-session-19';
const scopes={cohost_session:SECRET_SESSION,utterance_id:'utterance-1',sequence:1};
function deferred(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};}
function wav(rate=48000,seconds=0.2){
  const frames=Math.round(rate*seconds);
  return Buffer.from(encodePcmWav({sampleRate:rate,frames,chunks:[new Float32Array(frames).fill(0.1)]}));
}
function longerWav(){
  const buffer=wav(16000,15),result=Buffer.concat([buffer,Buffer.alloc(320)]);
  result.writeUInt32LE(result.length-8,4);result.writeUInt32LE(result.length-44,40);return result;
}
async function until(check,message){
  const deadline=Date.now()+2000;
  while(Date.now()<deadline){if(await check())return;await new Promise(resolve=>setTimeout(resolve,5));}
  assert.fail(message);
}
async function fixture(t,handle=async()=>({})){
  const scratch=await mkdtemp(join(tmpdir(),'cohost-http-')),calls=[];
  const token='a'.repeat(64),viewerKey='b'.repeat(64);
  const app=await serveRemotePanel({scratch,publicOrigin:'https://producer.example',token,viewerKey,
    action:async data=>{calls.push(data);return handle(data);}});
  const base='http://127.0.0.1:'+app.port;
  t.after(async()=>{await app.close();await rm(scratch,{recursive:true,force:true});});
  const post=(body,{key=token,origin,route='/api/action'}={})=>fetch(base+route,{method:'POST',
    headers:{...(key?{Authorization:'Bearer '+key}:{}),'Content-Type':'application/json',...(origin?{Origin:origin}:{})},
    body:JSON.stringify(body)});
  const get=(path,key=token)=>fetch(base+path,{headers:key?{Authorization:'Bearer '+key}:{}});
  return {app,scratch,calls,base,token,viewerKey,post,get};
}

test('cohost controls and audio require operator access and reject cross-origin requests',async t=>{
  const f=await fixture(t);
  const bodies=[{action:'cohost-enable'},{action:'cohost-disable',cohost_session:SECRET_SESSION},
    {action:'cohost-event',cohost_session:SECRET_SESSION,event:'heartbeat'},
    {action:'cohost-audio',...scopes,audio:wav().toString('base64')}];
  for(const body of bodies){
    assert.equal((await f.post(body,{key:null})).status,401);
    assert.equal((await f.post(body,{key:f.viewerKey})).status,403);
    assert.equal((await f.post(body,{origin:'https://attacker.example'})).status,403);
  }
  assert.deepEqual(f.calls,[]);
  assert.equal((await f.get('/api/status',f.viewerKey)).status,403);
});

test('cohost route rejects local paths, transcript injection, unexpected fields and malformed scopes',async t=>{
  const f=await fixture(t);
  const invalid=[
    {action:'cohost-enable',text:PRIVATE},
    {action:'cohost-disable',cohost_session:SECRET_SESSION,audioPath:'/private/file.wav'},
    {action:'cohost-event',...scopes,event:'speech-start',text:PRIVATE},
    {action:'cohost-event',...scopes,event:'heartbeat'},
    {action:'cohost-event',cohost_session:SECRET_SESSION,event:'shell'},
    {action:'cohost-event',...scopes,event:'speech-start',sequence:0},
    {action:'cohost-event',...scopes,event:'speech-start',utterance_id:'../secret'},
    {action:'cohost-event',event:'heartbeat'},
    {action:'cohost-audio',...scopes,audioPath:'/private/file.wav',audio:wav().toString('base64')},
    {action:'cohost-audio',...scopes,text:PRIVATE,audio:wav().toString('base64')},
    {action:'cohost-unknown',cohost_session:SECRET_SESSION}
  ];
  for(const body of invalid){
    const response=await f.post(body);assert.equal(response.status,400,JSON.stringify(body));
    assert.ok(!(await response.text()).includes(PRIVATE));
  }
  assert.deepEqual(f.calls,[]);assert.deepEqual(await readdir(f.scratch),[]);
});

test('empty, malformed and oversized cohost audio never reaches the recognizer',async t=>{
  const f=await fixture(t);
  const invalid=['','not base64!',Buffer.from('not a WAV').toString('base64'),longerWav().toString('base64'),
    Buffer.alloc(2_900_001).toString('base64')];
  for(const audio of invalid){
    const response=await f.post({action:'cohost-audio',...scopes,audio});
    assert.ok(response.status>=400&&response.status<500);
    const body=await response.json();assert.equal(typeof body.error,'string');
    assert.ok(!body.error.includes('RIFF'));assert.ok(!body.error.includes(f.scratch));
  }
  assert.deepEqual(f.calls,[]);assert.deepEqual(await readdir(f.scratch),[]);
});

test('cohost accepts actual microphone rates without loosening voice WAV defaults',async t=>{
  const observed=[];
  const f=await fixture(t,async data=>{
    if(data.action==='cohost-audio'){
      const bytes=await readFile(data.audioPath);
      const metadata=inspectWav(bytes,{allowedSampleRates:[16000,44100,48000]});
      observed.push(metadata.sample_rate_hz);
      assert.ok(!relative(f.scratch,data.audioPath).startsWith('..'));
      assert.equal((await stat(data.audioPath)).mode&0o777,0o600);
      assert.deepEqual(Object.keys(data).sort(),['action','audioPath','cohost_session','sequence','utterance_id']);
      return {accepted:true,transcribed:true,transcript:PRIVATE,error:'Raw '+PRIVATE,audioPath:data.audioPath};
    }
    return {};
  });
  for(const rate of [16000,44100,48000]){
    const bytes=wav(rate);
    if(rate!==48000)assert.throws(()=>inspectWav(bytes),/48 kHz/);
    else assert.equal(inspectWav(bytes).sample_rate_hz,48000);
    const response=await f.post({action:'cohost-audio',...scopes,audio:bytes.toString('base64')});
    assert.equal(response.status,200);
    const result=await response.json();assert.deepEqual(result,{accepted:true,stale:false,transcribed:true});
    assert.ok(!JSON.stringify(result).includes(PRIVATE));
    await until(async()=>!(await readdir(f.scratch)).length,'Co-host WAV cleanup did not finish');
  }
  assert.deepEqual(observed,[16000,44100,48000]);
});

test('cohost WAV is deleted on recognizer failure and its private exception is never returned',async t=>{
  let observedPath;
  const f=await fixture(t,async data=>{
    if(data.action==='cohost-audio'){
      observedPath=data.audioPath;assert.ok((await readFile(observedPath)).length);
      throw new Error(PRIVATE+' '+observedPath+' sk-not-a-real-key');
    }
    return {};
  });
  const response=await f.post({action:'cohost-audio',...scopes,audio:wav().toString('base64')});
  assert.equal(response.status,409);const text=await response.text();
  assert.ok(!text.includes(PRIVATE));assert.ok(!text.includes(f.scratch));assert.ok(!text.includes('sk-not-a-real-key'));
  assert.ok(observedPath);
  await until(async()=>!(await readdir(f.scratch)).length,'Failed cohost WAV was retained');
});

test('pending cohost uploads do not block new speech-start, heartbeat or STOP',async t=>{
  const finish=deferred(),entered=deferred();
  const f=await fixture(t,async data=>{
    if(data.action==='cohost-audio'){entered.resolve();await finish.promise;return {accepted:false,stale:true,transcript:PRIVATE};}
    return {accepted:true};
  });
  const upload=f.post({action:'cohost-audio',...scopes,audio:wav().toString('base64')});
  await entered.promise;
  const start={action:'cohost-event',cohost_session:SECRET_SESSION,utterance_id:'utterance-2',sequence:2,event:'speech-start'};
  assert.equal((await f.post(start)).status,200);assert.deepEqual(f.calls.at(-1),start);
  assert.equal((await f.post({action:'cohost-event',cohost_session:SECRET_SESSION,event:'heartbeat'})).status,200);
  assert.equal((await f.post({action:'stop'})).status,200);
  finish.resolve();const response=await upload;assert.deepEqual(await response.json(),{accepted:false,stale:true,transcribed:false});
  await until(async()=>!(await readdir(f.scratch)).length,'Pending cohost WAV cleanup failed');
});

test('duplicate and stale utterance identities are forwarded exactly without synthesizing new identities',async t=>{
  let seen=0;
  const f=await fixture(t,async data=>data.action==='cohost-event'?
    (++seen===1?{accepted:true,duplicate:true}:{accepted:false,stale:true}):{});
  const event={action:'cohost-event',...scopes,event:'speech-start'};
  assert.deepEqual(await (await f.post(event)).json(),{accepted:true,duplicate:true});
  assert.deepEqual(await (await f.post(event)).json(),{accepted:false,stale:true});
  assert.deepEqual(f.calls,[event,event]);
});

test('STOP during pending cohost-enable disables its late session and rejects the start',async t=>{
  const ready=deferred(),entered=deferred();
  const f=await fixture(t,async data=>{
    if(data.action==='cohost-enable'){entered.resolve();await ready.promise;
      return {enabled:true,cohost_session:SECRET_SESSION,state:'listening'};}
    return {};
  });
  const enable=f.post({action:'cohost-enable'});await entered.promise;
  assert.equal((await f.post({action:'stop'})).status,200);
  ready.resolve();const response=await enable;assert.equal(response.status,409);
  assert.ok(!(await response.text()).includes(SECRET_SESSION));
  assert.deepEqual(f.calls.map(data=>data.action),['cohost-enable','stop','cohost-disable']);
  assert.deepEqual(f.calls.at(-1),{action:'cohost-disable',cohost_session:SECRET_SESSION});
});

test('cohost control/status projections never echo recognizer text or arbitrary backend error details',async t=>{
  const leaked={transcript:PRIVATE,text:PRIVATE,error:PRIVATE,debug:{transcript:PRIVATE}};
  const state={available:true,configured:true,enabled:true,cohost_session:SECRET_SESSION,state:'listening',...leaked};
  const f=await fixture(t,async data=>{
    if(data.action==='status')return {cohost:state};
    if(data.action==='cohost-event')return {accepted:true,...leaked};
    return state;
  });
  for(const body of [{action:'cohost-enable'},
    {action:'cohost-event',cohost_session:SECRET_SESSION,event:'heartbeat'},
    {action:'cohost-disable',cohost_session:SECRET_SESSION}]){
    const response=await f.post(body);assert.equal(response.status,200);
    const result=await response.json();assert.ok(!JSON.stringify(result).includes(PRIVATE),body.action);
    if(body.action==='cohost-enable')assert.equal(result.cohost_session,SECRET_SESSION);
  }
  const status=await (await f.get('/api/status')).json();
  assert.ok(!JSON.stringify(status.cohost).includes(PRIVATE));
});

test('cohost static assets are served while stage access exposes no private cohost session or input',async t=>{
  const gate={enabled:true,generation:19,allow_audio:false};
  const f=await fixture(t,async data=>{
    if(data.action==='status')return {cohost:{enabled:true,cohost_session:SECRET_SESSION},history:[{input:PRIVATE}]};
    if(data.action==='media-status')return {available:true,cohost_gate:gate};
    return {};
  });
  for(const asset of ['/cohost-mic.js','/cohost-panel.js']){
    const response=await f.get(asset,null);assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/javascript/);assert.ok((await response.text()).length>500);
  }
  const stage=await f.get('/stage',null);assert.equal(stage.status,200);
  const html=await stage.text();assert.ok(!html.includes(SECRET_SESSION));assert.ok(!html.includes(PRIVATE));
  assert.equal((await f.get('/api/status',f.viewerKey)).status,403);
  const media=await f.post({action:'media-status'},{route:'/api/media',key:f.viewerKey});
  assert.equal(media.status,200);const body=await media.json();
  assert.deepEqual(body,{available:true,cohost_gate:gate});
  assert.ok(!JSON.stringify(body).includes(SECRET_SESSION));assert.ok(!JSON.stringify(body).includes(PRIVATE));
  assert.deepEqual(f.calls,[{action:'media-status',viewer_role:'obs'}]);
});
