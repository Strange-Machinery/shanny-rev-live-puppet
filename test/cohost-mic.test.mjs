import test from 'node:test';
import assert from 'node:assert/strict';
import {CohostVad,CohostMicrophone,encodePcmWav} from '../src/remote-web/cohost-mic.js';
import {attachCohostPanel} from '../src/remote-web/cohost-panel.js';

const samples=(ms,level=0,rate=16000)=>new Float32Array(Math.round(rate*ms/1000)).fill(level);
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};}
function vadFixture(options={}){
  const events=[],audio=[],overflow=[];let id=0;
  const vad=new CohostVad({sampleRate:16000,onEvent:event=>events.push(event),
    onAudio:value=>audio.push(value),onOverflow:value=>overflow.push(value),makeId:()=>`utterance-${++id}`,...options});
  return {vad,events,audio,overflow};
}

test('cohost VAD ignores silence/noise and announces onset before the final utterance',()=>{
  const {vad,events,audio}=vadFixture();
  vad.push(samples(1200,0.002));assert.equal(events.length,0);assert.equal(audio.length,0);
  vad.push(samples(70,0.2));assert.equal(events.length,0);
  vad.push(samples(10,0.2));assert.equal(events.length,1);assert.equal(events[0].event,'speech-start');
  assert.equal(audio.length,0);
  vad.push(samples(300,0.2));vad.push(samples(590));assert.equal(audio.length,0);
  vad.push(samples(10));assert.equal(events[1].event,'speech-end');assert.equal(audio.length,1);
  assert.equal(audio[0].utterance_id,events[0].utterance_id);assert.equal(audio[0].sequence,1);
  assert.equal(audio[0].frames,16000*1.1);
  assert.equal(audio[0].chunks[0][0],0.0020000000949949026);
});

test('cohost VAD keeps short pauses in the same utterance and bounds preroll',()=>{
  const {vad,events,audio}=vadFixture();
  vad.push(samples(10000));assert.ok(vad.preFrames<=3200);
  vad.push(samples(150,0.3));vad.push(samples(300));vad.push(samples(150,0.3));
  assert.equal(events.length,1);vad.push(samples(600));
  assert.deepEqual(events.map(event=>event.event),['speech-start','speech-end']);
  assert.equal(audio.length,1);
});

test('overlong speech discards bounded audio without surrendering the floor mid-sentence',()=>{
  const {vad,events,audio,overflow}=vadFixture();
  vad.push(samples(17000,0.2));
  assert.equal(events.length,1);assert.equal(events[0].event,'speech-start');
  assert.equal(overflow.length,1);assert.equal(vad.chunks.length,0);assert.equal(audio.length,0);
  vad.push(samples(600));assert.equal(events.at(-1).event,'speech-end');assert.equal(audio.length,0);
  vad.push(samples(200,0.2));vad.push(samples(600));
  assert.equal(audio.length,1);assert.equal(audio[0].sequence,2);assert.ok(audio[0].frames<=15*16000);
});

test('interrupt discards captured speech and never submits cancelled audio',()=>{
  const {vad,events,audio}=vadFixture();
  vad.push(samples(500,0.2));vad.reset();vad.push(samples(700));
  assert.equal(events.length,1);assert.equal(audio.length,0);
  vad.push(samples(100,0.2));vad.push(samples(600));
  assert.equal(audio.length,1);assert.equal(audio[0].sequence,2);
});

test('PCM WAV encodes the actual device rate, clips samples, and rejects oversized audio',()=>{
  const bytes=encodePcmWav({sampleRate:44100,frames:5,chunks:[new Float32Array([-2,-0.5,0,0.5,2])]});
  const view=new DataView(bytes.buffer);
  assert.equal(view.getUint32(24,true),44100);assert.equal(view.getUint32(28,true),88200);
  assert.equal(view.getUint32(40,true),10);assert.equal(view.getInt16(44,true),-32768);
  assert.equal(view.getInt16(52,true),32767);
  assert.throws(()=>encodePcmWav({sampleRate:16000,frames:240001,chunks:[new Float32Array(240001)]}));
  assert.throws(()=>encodePcmWav({sampleRate:16000,frames:20,chunks:[new Float32Array(2)]}));
});

class Events {
  constructor(){this.listeners=new Map();}
  addEventListener(type,callback){if(!this.listeners.has(type))this.listeners.set(type,new Set());this.listeners.get(type).add(callback);}
  removeEventListener(type,callback){this.listeners.get(type)?.delete(callback);}
  emit(type){for(const callback of this.listeners.get(type)||[])callback();}
}
function fakeTimers(){let id=0;const callbacks=new Map();return {callbacks,
  setInterval(callback){callbacks.set(++id,callback);return id;},clearInterval(key){callbacks.delete(key);}};}
function captureFixture({permission,rate=44100}={}){
  const track=new Events();track.stops=0;track.stop=()=>track.stops++;
  const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
  const nodes=[],contexts=[],events=[],audio=[],timers=fakeTimers();let now=1000,lost=0;
  const node=()=>{const value={connect(){},disconnect(){this.disconnected=true;}};nodes.push(value);return value;};
  class Context extends Events {
    constructor(){super();this.sampleRate=rate;this.state='running';this.audioWorklet={addModule:async()=>{}};
      this.destination={};contexts.push(this);}
    resume(){return Promise.resolve();}
    close(){this.state='closed';return Promise.resolve();}
    createMediaStreamSource(){return node();}
    createGain(){const value=node();value.gain={value:1};return value;}
  }
  class Worklet {
    constructor(){Object.assign(this,node());nodes[nodes.length-1]=this;this.port={onmessage:null};}
  }
  const mic=new CohostMicrophone({mediaDevices:{getUserMedia:()=>permission?.promise||Promise.resolve(stream)},
    AudioContextCtor:Context,AudioWorkletNodeCtor:Worklet,timers,now:()=>now,
    onEvent:event=>events.push(event),onAudio:value=>audio.push(value),onLost:()=>lost++});
  return {mic,stream,track,contexts,nodes,timers,events,audio,get lost(){return lost;},advance:ms=>{now+=ms;}};
}

test('microphone waits for activation, uses device sample rate and releases every resource on stop',async()=>{
  const f=captureFixture();assert.equal(await f.mic.start(),true);
  const port=f.mic.node.port;
  port.onmessage({data:samples(200,0.2,44100)});assert.equal(f.events.length,0);
  f.mic.activate();port.onmessage({data:samples(200,0.2,44100)});
  port.onmessage({data:samples(610,0,44100)});
  assert.equal(f.audio.length,1);assert.equal(f.audio[0].sampleRate,44100);
  f.mic.stop();assert.equal(port.onmessage,null);assert.equal(f.track.stops,1);
  assert.equal(f.contexts[0].state,'closed');assert.equal(f.timers.callbacks.size,0);
  assert.equal(f.mic.stream,null);assert.equal(f.mic.vad,null);
  assert.ok(f.nodes.every(value=>value.disconnected));
});

test('STOP during microphone permission cannot leak a late stream or create an audio context',async()=>{
  const permission=deferred(),f=captureFixture({permission});
  const starting=f.mic.start();f.mic.stop();permission.resolve(f.stream);
  assert.equal(await starting,false);assert.equal(f.track.stops,1);assert.equal(f.contexts.length,0);
});

test('device loss and stalled audio fail closed exactly once',async()=>{
  const f=captureFixture();await f.mic.start();f.mic.activate();
  f.track.emit('mute');f.track.emit('ended');assert.equal(f.lost,1);assert.equal(f.mic.running,false);
  const stalled=captureFixture();await stalled.mic.start();stalled.mic.activate();stalled.advance(3100);
  for(const callback of [...stalled.timers.callbacks.values()])callback();
  assert.equal(stalled.lost,1);assert.equal(stalled.track.stops,1);
});

function panelFixture({handler=async()=>({}),micStart=async()=>true}={}){
  const elements=new Map(['cohost-start','cohost-mute','cohost-controls','cohost-status','device'].map(id=>
    [id,{disabled:false,textContent:'',dataset:{},value:''}]));
  const document={getElementById:id=>elements.get(id)},window=new Events(),timers=fakeTimers(),calls=[];
  let callbacks,mic;
  const panel=attachCohostPanel({document,window,timers,api:async(path,body,signal)=>{
    calls.push({path,body,signal});
    if(body.action==='cohost-enable')return handler(body,signal).then(value=>({enabled:true,cohost_session:'session-1',...value}));
    return handler(body,signal);
  },createMicrophone:options=>{
    callbacks=options;return mic={start:micStart,activate(){this.activated=true;},stop(){this.stopped=true;},interrupt(){this.interrupted=true;}};
  }});
  panel.update({cohost:{enabled:false,configured:true}});
  return {panel,calls,elements,window,timers,get callbacks(){return callbacks;},get mic(){return mic;}};
}
const utterance=(event,id,sequence)=>({event,utterance_id:id,sequence});
const audioClip=(id,sequence)=>({utterance_id:id,sequence,sampleRate:16000,frames:160,chunks:[samples(10,0.2)]});

test('speech controls stay ordered and stale queued audio is discarded before upload',async()=>{
  const gate=deferred();
  const f=panelFixture({handler:async body=>body.event==='speech-start'&&body.utterance_id==='a'?gate.promise:{}});
  await f.panel.start();
  f.callbacks.onEvent(utterance('speech-start','a',1));
  f.callbacks.onEvent(utterance('speech-end','a',1));f.callbacks.onAudio(audioClip('a',1));
  await settle();assert.equal(f.calls.filter(c=>c.body.event==='speech-end').length,0);
  f.callbacks.onEvent(utterance('speech-start','b',2));
  f.callbacks.onEvent(utterance('speech-end','b',2));f.callbacks.onAudio(audioClip('b',2));
  gate.resolve({});await settle();await settle();
  assert.deepEqual(f.calls.filter(c=>['speech-start','speech-end'].includes(c.body.event)).map(c=>[c.body.event,c.body.utterance_id]),
    [['speech-start','a'],['speech-end','a'],['speech-start','b'],['speech-end','b']]);
  assert.deepEqual(f.calls.filter(c=>c.body.action==='cohost-audio').map(c=>c.body.utterance_id),['b']);
  f.panel.stop();
});

test('new speech aborts audio upload and never waits for transcription before taking the floor',async()=>{
  const upload=deferred();const f=panelFixture({handler:async body=>body.action==='cohost-audio'?upload.promise:{}});
  await f.panel.start();f.callbacks.onEvent(utterance('speech-start','a',1));
  f.callbacks.onEvent(utterance('speech-end','a',1));f.callbacks.onAudio(audioClip('a',1));
  await settle();const request=f.calls.find(c=>c.body.action==='cohost-audio');assert.ok(request);
  f.callbacks.onEvent(utterance('speech-start','b',2));await settle();
  assert.equal(request.signal.aborted,true);
  assert.ok(f.calls.some(c=>c.body.event==='speech-start'&&c.body.utterance_id==='b'));
  upload.resolve({transcript:'PRIVATE SENTINEL'});await settle();
  assert.ok(!f.elements.get('cohost-status').textContent.includes('PRIVATE SENTINEL'));f.panel.stop();
});

test('a late enable response after STOP is disabled and cannot reactivate capture',async()=>{
  const enable=deferred();const f=panelFixture({handler:async body=>body.action==='cohost-enable'?enable.promise:{}});
  const start=f.panel.start();await settle();f.panel.stop({notify:false,reason:'stopped'});
  enable.resolve({});await start;await settle();
  assert.equal(f.panel.active,false);assert.equal(f.mic.activated,undefined);assert.equal(f.mic.stopped,true);
  assert.ok(f.calls.some(c=>c.body.action==='cohost-disable'&&c.body.cohost_session==='session-1'));
});

test('heartbeat failure stops capture and sends a microphone loss event without transcript data',async()=>{
  const f=panelFixture({handler:async body=>{if(body.event==='heartbeat')throw new Error('private backend detail');return {};}});
  await f.panel.start();await settle();
  assert.equal(f.panel.active,false);assert.equal(f.mic.stopped,true);
  assert.ok(f.calls.some(c=>c.body.event==='microphone-lost'));
  assert.ok(!f.elements.get('cohost-status').textContent.includes('private backend detail'));
  assert.ok(f.calls.every(c=>!('text' in c.body)&&!('transcript' in c.body)));
});

test('a status poll begun before Start cannot turn off the newly armed microphone',async()=>{
  const f=panelFixture();const generation=f.panel.generation;
  await f.panel.start();
  f.panel.update({cohost:{enabled:false,configured:true}},{online:true,generation});
  assert.equal(f.panel.active,true);assert.equal(f.mic.stopped,undefined);
  f.panel.update({cohost:{enabled:false,configured:true}},{online:true,generation:f.panel.generation});
  assert.equal(f.panel.active,false);assert.equal(f.mic.stopped,true);
});
