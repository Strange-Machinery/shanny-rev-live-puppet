import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {LiveCohostController} from '../src/live-cohost.mjs';

const deferred=()=>{let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};};
const flush=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(t,{whisper,warmup,pause,quietMs=0,leaseMs=5000,replyStartMs=20000,
    transcriptionMs=15000,maxSpeechMs=120000,pauseDonations}={}){
  let clock=10000,revision=0,nextTurn=0;
  const calls={stop:0,arm:0,silence:[],submit:[],transcribe:[],donations:0};
  const gates=[],turns=[];
  const session={mode:'muted',epoch:0,scope:{session_id:'native-session'},history:[],turn:null,
    whisper:{async transcribe(input){calls.transcribe.push(input);return whisper?whisper(input):
      {final:true,text:'PRIVATE_BUFF_TRANSCRIPT: what did you mean?'};}},
    async stop(){calls.stop++;revision++;this.epoch++;this.mode='muted';
      if(this.turn){this.turn.abort.abort();this.turn.done.resolve();this.turn=null;}},
    async arm(){calls.arm++;this.mode='live';return {session_id:this.scope.session_id,mode_epoch:this.epoch};},
    async silence(options){const wasLive=this.mode==='live';calls.silence.push(options);revision++;this.epoch++;
      if(this.turn){this.turn.abort.abort();this.turn.done.resolve();this.turn=null;}
      this.mode=wasLive?'live':'muted';},
    async submit(input){
      assert.equal(this.mode,'live');assert.equal(this.turn,null);
      assert.equal(input.session_id,this.scope.session_id);assert.equal(input.mode_epoch,this.epoch);
      calls.submit.push(input);
      const done=deferred(),turn={id:'turn-'+(++nextTurn),abort:new AbortController(),done};
      turn.task=done.promise.then(()=>{
        if(!turn.abort.signal.aborted)this.history.push({actor:'REV',text:'The completed reply.',source:'cohost',input:input.text});
        if(this.turn===turn)this.turn=null;
      });
      this.turn=turn;turns.push(turn);return {turn_id:turn.id,status:'accepted'};
    }};
  const director={warmup:warmup||(async()=>{}),status:()=>({primary:'skyfall',last_route:'skyfall'})};
  const controller=new LiveCohostController({session,director,now:()=>clock,
    pause:pause||(async ms=>{clock+=ms;}),quietMs,leaseMs,replyStartMs,transcriptionMs,maxSpeechMs,autoTick:false,
    pauseDonations:async()=>{calls.donations++;await pauseDonations?.();},
    onGate:value=>gates.push(value)});
  t.after(()=>controller.close());
  const scope=()=>controller.sessionId;
  const event=(event,sequence=1,utterance_id='utt-'+sequence)=>controller.event({
    cohost_session:scope(),event,sequence,utterance_id});
  const audio=(sequence=1,utterance_id='utt-'+sequence)=>controller.audio({
    cohost_session:scope(),sequence,utterance_id,audioPath:'/private/synthetic.wav'});
  return {controller,session,calls,gates,turns,event,audio,scope,
    advance:ms=>clock+=ms,setTime:value=>{clock=value;},get time(){return clock;},
    async enable(){await controller.enable();},
    async utterance(sequence=1){await event('speech-start',sequence);await event('speech-end',sequence);return audio(sequence);},
    nativeRevision:()=>revision};
}

test('cohost starts explicitly, pauses donations, and publishes only the audio gate whitelist',async t=>{
  const f=fixture(t);
  assert.equal(f.controller.status().enabled,false);
  assert.equal(f.controller.status().state,'off');
  await f.enable();
  assert.equal(f.calls.donations,1);assert.equal(f.calls.stop,0,'activation must preserve the continuous video publisher');
  assert.deepEqual(f.calls.silence,[{keepPresentation:true}]);assert.equal(f.calls.arm,1);
  assert.equal(f.controller.status().state,'listening');
  assert.equal(f.controller.status().provider.primary,'skyfall');
  assert.ok(f.scope());
  for(const gate of f.gates)assert.deepEqual(Object.keys(gate).sort(),['allow_audio','enabled','generation']);
  assert.deepEqual(f.gates.at(-1),{enabled:true,generation:1,allow_audio:false});
  await assert.rejects(f.controller.enable(),/already owns/);
});

test('starting during an existing performance rejects before pausing donations or changing the gate',async t=>{
  const f=fixture(t);f.session.mode='live';
  const done=deferred();f.session.turn={id:'paid-performance',abort:new AbortController(),done,task:done.promise};
  await assert.rejects(f.controller.enable(),/Finish the current performance/);
  assert.equal(f.calls.donations,0);assert.equal(f.gates.length,0);
  assert.equal(f.calls.stop,0);assert.equal(f.calls.silence.length,0);assert.equal(f.calls.arm,0);
  assert.equal(f.session.turn.id,'paid-performance');assert.equal(f.session.turn.abort.signal.aborted,false);
  assert.equal(f.controller.state,'off');assert.equal(f.controller.sessionId,null);
});

test('new human speech invalidates native voice before the event reply and duplicate starts share interruption',async t=>{
  const f=fixture(t);await f.enable();
  const hold=deferred();let interrupts=0;
  f.session.silence=()=>{interrupts++;f.session.mode='silencing';return hold.promise.then(()=>{f.session.mode='live';});};
  const event=f.event('speech-start');
  assert.equal(interrupts,1,'native invalidation starts synchronously');
  assert.equal(f.gates.at(-1).allow_audio,false);
  await event;
  assert.equal((await f.event('speech-start')).duplicate,true);
  await f.event('speech-start',2);
  assert.equal(interrupts,1,'overlapping new utterance shares in-progress silence transition');
  hold.resolve();await flush();
  assert.equal(f.controller.state,'hearing');assert.equal(f.session.mode,'live');
  assert.equal(f.controller.lastSequence,2);
});

test('speech-end must precede audio and repeated final audio cannot create multiple replies',async t=>{
  const f=fixture(t);await f.enable();await f.event('speech-start');
  assert.equal((await f.audio()).stale,true);assert.equal(f.calls.transcribe.length,0);
  await f.event('speech-end');assert.equal((await f.event('speech-end')).duplicate,true);
  const first=await f.audio();assert.deepEqual(first,{accepted:true,transcribed:true});
  assert.equal((await f.audio()).stale,true);await flush();
  assert.equal(f.calls.transcribe.length,1);assert.equal(f.calls.submit.length,1);
  assert.equal(f.calls.submit[0].kind,'cohost');assert.equal(f.controller.counts.replies,0);
  f.turns[0].done.resolve();await flush();
  assert.equal(f.controller.counts.replies,1);assert.equal(f.controller.state,'listening');
  assert.equal((await f.event('speech-start')).stale,true,'completed sequence cannot be replayed');
});

test('stale sequences, wrong utterance ids, and prior microphone sessions never enter transcription',async t=>{
  const f=fixture(t);await f.enable();const oldScope=f.scope();
  await f.event('speech-start',3);
  assert.equal((await f.event('speech-start',2)).stale,true);
  assert.equal((await f.event('speech-end',3,'another-id')).stale,true);
  assert.equal((await f.audio(3,'another-id')).stale,true);
  await assert.rejects(f.controller.event({cohost_session:'wrong',event:'heartbeat'}),/stale/);
  await f.controller.disable();await f.enable();
  await assert.rejects(f.controller.event({cohost_session:oldScope,event:'speech-start',sequence:4,utterance_id:'old'}),/stale/);
  assert.equal(f.calls.transcribe.length,0);
});

test('new utterance aborts old ASR and a late transcript cannot reserve or speak on the new floor',async t=>{
  const first=deferred();
  const f=fixture(t,{whisper:({signal})=>first.promise});await f.enable();
  await f.event('speech-start');await f.event('speech-end');
  const upload=f.audio();await flush();
  const firstSignal=f.calls.transcribe[0].signal;
  await f.event('speech-start',2);assert.equal(firstSignal.aborted,true);
  first.resolve({final:true,text:'PRIVATE_OLD_TRANSCRIPT'});
  assert.equal((await upload).stale,true);await flush();
  assert.equal(f.calls.submit.length,0);assert.equal(f.controller.utterance.sequence,2);
  assert.equal(f.controller.state,'hearing');assert.equal(f.controller.hostContext.length,0);
});

test('human speech during a pending model or playback turn cancels it without committing stale completion',async t=>{
  const f=fixture(t);await f.enable();await f.utterance();await flush();
  const prior=f.turns[0],generation=f.gates.at(-1).generation;
  assert.equal(f.controller.state,'thinking');assert.equal(f.controller.counts.replies,0);
  await f.event('speech-start',2);
  assert.equal(prior.abort.signal.aborted,true);assert.equal(f.gates.at(-1).allow_audio,false);
  assert.ok(f.gates.at(-1).generation>generation);
  prior.done.resolve();await flush();
  assert.equal(f.controller.counts.replies,0);assert.equal(f.session.history.length,0);
  f.controller.observe({type:'line.started',turn_id:prior.id});
  assert.equal(f.controller.state,'hearing','old playback receipt cannot reacquire the floor');
  await f.event('speech-end',2);await f.audio(2);await flush();
  assert.equal(f.calls.submit.length,2);
});

test('quiet holdoff is cancellable and a later speech segment wins before any model submit',async t=>{
  const hold=deferred();let heldSignal;
  const f=fixture(t,{quietMs:250,pause:async(_ms,_value,{signal})=>{heldSignal=signal;return hold.promise;}});
  await f.enable();await f.utterance();await flush();
  assert.equal(f.calls.submit.length,0);
  await f.event('speech-start',2);assert.equal(heldSignal.aborted,true);
  hold.resolve();await flush();assert.equal(f.calls.submit.length,0);
  assert.equal(f.controller.state,'hearing');
});

test('short interrupted host segments remain bounded private context for the next response',async t=>{
  let next=0;const f=fixture(t,{whisper:async()=>({final:true,text:'PRIVATE_FRAGMENT_'+(++next)})});
  await f.enable();
  for(let sequence=1;sequence<=4;sequence++){await f.utterance(sequence);await flush();}
  assert.equal(f.controller.hostContext.length,3);
  assert.equal(f.calls.submit.at(-1).text,'PRIVATE_FRAGMENT_2\nPRIVATE_FRAGMENT_3\nPRIVATE_FRAGMENT_4');
  f.turns.at(-1).done.resolve();await flush();
  await f.utterance(5);await flush();
  assert.equal(f.calls.submit.at(-1).text,'PRIVATE_FRAGMENT_5','completed sequence is not reread as pending speech');
});

test('no raw host transcript, file path, or model error appears in status, gates, or upload reply',async t=>{
  const f=fixture(t);await f.enable();const reply=await f.utterance();await flush();
  const serialized=JSON.stringify({status:f.controller.status(),gates:f.gates,reply});
  assert.equal(serialized.includes('PRIVATE_BUFF_TRANSCRIPT'),false);
  assert.equal(serialized.includes('/private/'),false);
  assert.equal(serialized.includes('what did you mean'),false);
  f.session.history.push({actor:'SHANNY',source:'donation',input:'retained donation'},
    {actor:'REV',source:'cohost',input:'PRIVATE_SESSION_HISTORY'});
  await f.controller.disable();
  assert.equal(f.controller.hostContext.length,0);
  assert.deepEqual(f.session.history,[{actor:'SHANNY',source:'donation',input:'retained donation'}]);
});

test('Whisper failure is sanitized and recovers listening without synthesizing empty speech',async t=>{
  const f=fixture(t,{whisper:async()=>{throw new Error('PRIVATE decoder failure /secret/path');}});
  await f.enable();
  assert.deepEqual(await f.utterance(),{accepted:false,error_code:'transcription_failed'});
  assert.equal(f.controller.state,'listening');assert.equal(f.controller.enabled,true);
  assert.equal(f.calls.submit.length,0);assert.equal(f.controller.counts.transcription_failures,1);
  assert.equal(JSON.stringify(f.controller.status()).includes('PRIVATE'),false);
});

test('a transcription deadline settles even if the recognizer ignores abort',async t=>{
  const f=fixture(t,{transcriptionMs:1000,whisper:async()=>new Promise(()=>{})});
  await f.enable();
  const upload=f.utterance();
  const result=await Promise.race([upload.then(value=>({settled:true,value})),delay(1500).then(()=>({settled:false}))]);
  assert.equal(result.settled,true,'timeout must settle the upload and release its scratch audio');
  assert.deepEqual(result.value,{accepted:false,error_code:'transcription_failed'});
  assert.equal(f.calls.submit.length,0);assert.equal(f.controller.state,'listening');
});

test('heartbeat cannot revive an expired lease and old disable cannot stop a replacement session',async t=>{
  const f=fixture(t,{leaseMs:1000});await f.enable();const old=f.scope();
  f.advance(1001);
  await assert.rejects(f.event('heartbeat'),/expired/);
  assert.equal(f.controller.enabled,false);assert.equal(f.controller.state,'suspended');
  assert.equal(f.controller.errorCode,'microphone_disconnected');assert.equal(f.session.mode,'muted');
  await f.enable();const current=f.scope();
  const stale=await f.controller.disable({cohost_session:old});
  assert.equal(stale.stale,true);assert.equal(f.scope(),current);assert.equal(f.controller.enabled,true);
});

test('lease expiry during a response invalidates model/audio and requires explicit start to recover',async t=>{
  const f=fixture(t,{leaseMs:1000});await f.enable();await f.utterance();await flush();
  const pending=f.turns[0];f.advance(1001);await f.controller.tick();
  assert.equal(pending.abort.signal.aborted,true);assert.equal(f.controller.enabled,false);
  assert.deepEqual(f.gates.at(-1),{enabled:false,generation:f.controller.generation,allow_audio:true});
  pending.done.resolve();await flush();assert.equal(f.controller.counts.replies,0);
  await assert.rejects(f.event('heartbeat'),/stale/);
});

test('STOP during warmup does not arm or resurrect cohost after the model eventually responds',async t=>{
  const warm=deferred();let signal;
  const f=fixture(t,{warmup:async input=>{signal=input.signal;return warm.promise;}});
  const starting=f.controller.enable();await flush();
  assert.equal(f.controller.state,'starting');assert.equal(f.calls.arm,0);
  await f.controller.disable({reason:'stop'});
  assert.equal(signal.aborted,true);warm.resolve();
  await assert.rejects(starting,/could not start/);
  assert.equal(f.calls.arm,0);assert.equal(f.controller.state,'off');assert.equal(f.controller.enabled,false);
  assert.equal(f.session.mode,'muted');
});

test('pending paid donations retain their queue and do not auto-enable when cohost stops',async t=>{
  const paid={enabled:true,pending:['paid-a','paid-b'],restarts:0};
  const f=fixture(t,{pauseDonations:async()=>{paid.enabled=false;}});
  await f.enable();await f.controller.disable();
  assert.deepEqual(paid.pending,['paid-a','paid-b']);assert.equal(paid.enabled,false);
  assert.equal(f.calls.donations,1);assert.equal(paid.restarts,0);
});

test('missing audio and a reply that never starts cannot hold the conversation forever',async t=>{
  const f=fixture(t,{replyStartMs:1000});await f.enable();
  await f.event('speech-start');await f.event('speech-end');f.advance(3001);await f.controller.tick();
  assert.equal(f.controller.utterance,null);assert.equal(f.controller.state,'listening');
  await f.event('heartbeat');await f.utterance(2);await flush();
  const pending=f.turns[0];f.advance(1001);await f.controller.tick();
  assert.equal(pending.abort.signal.aborted,true);assert.equal(f.controller.errorCode,'response_expired');
  assert.equal(f.controller.state,'listening');assert.equal(f.controller.enabled,true);
});

test('playback receipt must match the admitted turn before it can change cohost speaking state',async t=>{
  const f=fixture(t);await f.enable();await f.utterance();await flush();
  f.controller.observe({type:'line.started',turn_id:'wrong'});assert.equal(f.controller.state,'thinking');
  f.controller.observe({type:'line.started',turn_id:f.turns[0].id});assert.equal(f.controller.state,'speaking');
  f.advance(21000);await f.event('heartbeat').catch(()=>{});
  // The matching receipt permits ordinary playback time, but never defeats mic lease expiry.
  assert.equal(f.controller.enabled,false);
});

test('zero is a valid ended timestamp and never means the host is still speaking',async t=>{
  const f=fixture(t);f.setTime(0);await f.enable();await f.event('speech-start');
  assert.equal(f.controller.status().human_speaking,true);
  await f.event('speech-end');assert.equal(f.controller.status().human_speaking,false);
});

test('a new microphone cannot acquire the floor until the previous native stop finishes',async t=>{
  const f=fixture(t);await f.enable();
  const hold=deferred(),stop=f.session.stop.bind(f.session);
  f.session.stop=async()=>{await stop();await hold.promise;};
  const stopping=f.controller.disable();
  assert.equal(f.controller.enabled,false);assert.equal(f.controller.active,true);
  await assert.rejects(f.enable(),/already owns/);
  hold.resolve();await stopping;
  assert.equal(f.controller.active,false);
  await f.enable();assert.equal(f.controller.enabled,true);assert.equal(f.session.mode,'live');
});

test('response expiry cannot overwrite newer human speech while native interruption settles',async t=>{
  const f=fixture(t,{replyStartMs:1000});await f.enable();await f.utterance();await flush();
  const hold=deferred(),silence=f.session.silence.bind(f.session);
  f.session.silence=async options=>{await silence(options);await hold.promise;};
  f.advance(1001);const expiring=f.controller.tick();
  await f.event('speech-start',2);assert.equal(f.controller.state,'hearing');
  hold.resolve();await expiring;
  assert.equal(f.controller.state,'hearing');assert.equal(f.controller.utterance.sequence,2);
  assert.equal(f.controller.errorCode,null,'the new utterance has not expired');
});
