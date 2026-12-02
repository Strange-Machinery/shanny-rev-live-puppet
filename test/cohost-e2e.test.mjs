import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createLiveServer} from '../src/live-server.mjs';
import {createLocalPuppetGateway} from '../src/donations/gateway-client.mjs';
import {ConversationSession} from '../src/conversation-session.mjs';
import {LiveCohostController} from '../src/live-cohost.mjs';
import {createCohostDirector} from '../src/cohost-director.mjs';
import {serveRemotePanel} from '../src/remote-panel.mjs';
import {createStageMedia} from '../src/stage-media.mjs';
import {mockSpeechWav,inspectWav} from '../src/wav.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const plan={lines:[
  {actor:'SHANNY',text:'Buff, you keep moving the goalposts.',mood:'anger'},
  {actor:'REV',text:'She moved them before you arrived.',mood:'skeptical'}
],rev_reason:'Rev disputes her accusation'};
async function until(read,label,timeout=1500){
  const end=Date.now()+timeout;
  while(Date.now()<end){const value=await read();if(value)return value;await delay(8);}
  throw new Error('Cohost integration did not reach '+label);
}

/** All HTTP/state/queue/media implementations are real. Only inference and
 * native device receipts are synthetic. This is not an acoustic/Unity test. */
async function harness(t){
  const token='cohost-native-integration-fixture-token';
  const scratch=await mkdtemp(join(tmpdir(),'cohost-e2e-'));
  const voiceCalls=[],writerCalls=[],whisperCalls=[],nativeCommands=[],nativeErrors=[];
  let donationCalls=0,donationPauses=0,writer=async()=>JSON.stringify(plan),recognizer;
  const live=createLiveServer({token,port:0,startMuted:true,provider:{
    name:'SYNTHETIC_PCM',async generate(request){voiceCalls.push(request);return mockSpeechWav(request.text);}
  }});
  const {port}=await live.start(),base='http://127.0.0.1:'+port;
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const native=async(path,body)=>fetch(base+path,{method:body===undefined?'GET':'POST',headers,
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const gateway=createLocalPuppetGateway({url:base,token});
  const media=await createStageMedia({token});
  const mediaPost=async(path,body)=>{
    const response=await fetch(media.url+path,{method:'POST',headers,body:JSON.stringify(body)});
    const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;
  };
  await mediaPost('/poll',{state:'ready'});
  let controller,viewer,closed=false,nativeTask=null;
  const presented=new Set(),commands=new Set();
  const pollNative=()=>{
    if(closed||nativeTask)return;
    nativeTask=(async()=>{
      const state=await mediaPost('/poll',{state:'ready'});
      for(const command of state.commands){
        if(commands.has(command.id))continue;
        commands.add(command.id);nativeCommands.push(command.alias);
        await mediaPost('/command-receipt',{id:command.id,accepted:true,duration_ms:20000});
      }
      const info=media.info();
      if(viewer&&info.presentation_visible&&info.cohost_gate?.allow_audio&&
          !presented.has(info.presentation_nonce)){
        media.viewer({action:'media-presented',id:viewer,nonce:info.presentation_nonce});
        presented.add(info.presentation_nonce);
      }
    })().catch(error=>{if(!closed)nativeErrors.push(error);}).finally(()=>{nativeTask=null;});
  };
  const poller=setInterval(pollNative,8);
  const cohostDirector=createCohostDirector({notes:'PRIVATE_E2E_CHARACTER_NOTES',complete:async request=>{
    if(request.responseSchema?.properties?.ready)return '{"ready":true}';
    writerCalls.push(request);return writer(request);
  }});
  const session=new ConversationSession({gateway,cohostDirector,
    director:{async generate(){donationCalls++;throw new Error('Donation writer must not handle cohost turns');}},
    whisper:{async transcribe(input){
      whisperCalls.push(input);inspectWav(await readFile(input.audioPath));
      return recognizer?recognizer(input):{final:true,text:'PRIVATE_BUFF_E2E_TEXT_'+whisperCalls.length};
    }},
    onChange:event=>{
      controller?.observe(event);
      if(event.type==='line.started')media.setCaption({actor:event.actor,text:event.text});
      else if(event.type==='line.finished')media.setCaption(null);
    },
    presentation:{
      begin:({rain,popup,signal})=>{assert.equal(rain,false);media.setPopup(popup);
        return media.animate({id:'seated_response',targets:['SHANNY','REV'],signal});},
      end:({signal})=>media.animate({id:'presentation_end',targets:['SHANNY','REV'],signal}),
      waitVisible:options=>media.waitForViewer({...options,timeoutMs:1000}),
      stop:()=>media.stopAnimations(),clearCaption:()=>media.setCaption(null)
    }});
  await session.initialize();
  controller=new LiveCohostController({session,director:cohostDirector,quietMs:0,autoTick:false,
    pauseDonations:async()=>{donationPauses++;},onGate:gate=>media.setCohostGate(gate)});
  const action=async input=>{
    if(input.action==='status')return {...session.status(),cohost:controller.status(),media:media.info(),donations:{enabled:false,pending:2}};
    if(input.action==='cohost-enable')return controller.enable();
    if(input.action==='cohost-disable')return controller.disable({cohost_session:input.cohost_session});
    if(input.action==='cohost-event')return controller.event(input);
    if(input.action==='cohost-audio')return controller.audio(input);
    if(input.action==='stop'){await controller.disable({reason:'stop'});return {stopped:true};}
    if(input.action==='silence')return controller.silence();
    if(input.action==='donation-status')return {enabled:false,pending:2};
    if(input.action.startsWith('media-'))return media.viewer(input);
    throw new Error('Unexpected fixture action');
  };
  const app=await serveRemotePanel({action,publicOrigin:'https://cohost.example',scratch});
  const panel='http://127.0.0.1:'+app.port;
  const panelHeaders={Authorization:'Bearer '+app.token,'Content-Type':'application/json'};
  async function send(input){
    const response=await fetch(panel+'/api/action',{method:'POST',headers:panelHeaders,body:JSON.stringify(input)});
    return {status:response.status,body:await response.json()};
  }
  const link=await (await fetch(panel+'/api/obs-link',{headers:panelHeaders})).json();
  const viewerToken=new URLSearchParams(new URL(link.url).hash.slice(1)).get('key');
  async function viewerRequest(input){
    const response=await fetch(panel+'/api/media',{method:'POST',headers:{
      Authorization:'Bearer '+viewerToken,'Content-Type':'application/json'},body:JSON.stringify(input)});
    assert.equal(response.status,200);return response.json();
  }
  viewer=(await viewerRequest({action:'media-open'})).id;
  const events=async()=>{const response=await native('/v1/events');assert.equal(response.status,200);return response.json();};
  const event=async(type,{after=0,actor}={})=>until(async()=>{
    const page=await events();return page.events.find(row=>row.seq>after&&row.type===type&&(!actor||row.actor===actor));
  },type+' '+(actor||''));
  const speech=async(type,sequence)=>send({action:'cohost-event',cohost_session:controller.sessionId,
    event:type,sequence,utterance_id:'utterance-'+sequence});
  const audio=sequence=>send({action:'cohost-audio',cohost_session:controller.sessionId,
    sequence,utterance_id:'utterance-'+sequence,audio:mockSpeechWav('Synthetic microphone clip').toString('base64')});
  const receipt=async(row,state)=>{
    const response=await native('/v1/playback',{id:row.id,actor:row.actor,session_id:row.session_id,
      epoch:row.epoch,state,transport_decode_ms:1});
    return {status:response.status,body:await response.json()};
  };
  const start=async row=>{
    const audio=await native(row.audio_path);assert.equal(audio.status,200);
    const bytes=Buffer.from(await audio.arrayBuffer());inspectWav(bytes);
    assert.ok(bytes.length>44);
    assert.equal((await receipt(row,'started')).status,200);
  };
  t.after(async()=>{
    closed=true;clearInterval(poller);await nativeTask;
    await app.close();await controller.close();await media.close();await live.close();
    await rm(scratch,{recursive:true,force:true});
  });
  return {live,gateway,controller,session,media,app,panel,headers:panelHeaders,scratch,
    send,speech,audio,native,events,event,receipt,start,viewerRequest,voiceCalls,writerCalls,whisperCalls,
    nativeCommands,nativeErrors,get donationCalls(){return donationCalls;},get donationPauses(){return donationPauses;},
    setWriter:value=>{writer=value;},setRecognizer:value=>{recognizer=value;},
    async enable(){const reply=await send({action:'cohost-enable'});assert.equal(reply.status,200,JSON.stringify(reply.body));return reply.body;},
    async utterance(sequence){assert.equal((await speech('speech-start',sequence)).status,200);
      assert.equal((await speech('speech-end',sequence)).status,200);const reply=await audio(sequence);
      assert.equal(reply.status,200);assert.equal(reply.body.accepted,true);return reply.body;},
    async status(){return (await fetch(panel+'/api/status',{headers:panelHeaders})).json();}
  };
}

test('real cohost stack: authenticated mic -> held voices -> native playback receipts -> persistent listening', {timeout:5000},async t=>{
  const f=await harness(t);
  assert.equal((await fetch(f.panel+'/api/action',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'cohost-enable'})})).status,401);
  const enabled=await f.enable();assert.equal(enabled.enabled,true);assert.equal(f.donationPauses,1);
  const upload=await f.utterance(1);
  const shanny=await f.event('speech.ready',{actor:'SHANNY'});
  const preparedShanny=(await f.events()).events.find(row=>row.type==='speech.prepared'&&row.id===shanny.id);
  assert.ok(preparedShanny.seq<shanny.seq);assert.equal(shanny.prepared_release,true);
  await f.start(shanny);
  const revHeld=await f.event('speech.prepared',{actor:'REV'});
  assert.equal((await f.native('/v1/audio/'+revHeld.id)).status,409,'Rev audio stays held until Shanny actually finishes');
  assert.equal((await f.events()).events.some(row=>row.type==='speech.ready'&&row.id===revHeld.id),false);
  assert.equal(f.controller.counts.replies,0);
  assert.equal((await f.receipt(shanny,'finished')).status,200);
  const rev=await f.event('speech.ready',{after:shanny.seq,actor:'REV'});
  await f.start(rev);assert.equal((await f.receipt(rev,'finished')).status,200);
  await until(()=>f.controller.state==='listening'&&f.controller.counts.replies===1,'completed cohost turn');
  assert.equal(f.media.info().presentation_visible,true);
  assert.deepEqual(f.media.info().popup,{type:'cohost'});
  assert.equal(f.nativeCommands.includes('presentation_end'),false);
  assert.deepEqual(f.voiceCalls.map(row=>row.actor),['SHANNY','REV']);
  assert.deepEqual(f.voiceCalls.map(row=>row.text),plan.lines.map(row=>row.text));
  assert.equal(f.donationCalls,0);assert.equal(f.session.history.length,2);
  const visible=await f.viewerRequest({action:'media-status'});
  const observed=JSON.stringify({enabled,upload,status:await f.status(),visible});
  assert.equal(observed.includes('PRIVATE_BUFF_E2E_TEXT'),false);
  assert.equal(observed.includes('PRIVATE_E2E_CHARACTER_NOTES'),false);
  assert.equal(observed.includes('utterance.wav'),false);
  await until(async()=>(await readdir(f.scratch)).length===0,'temporary WAV cleanup');
  assert.deepEqual(f.nativeErrors,[]);
});

test('real cohost interruption rejects old native receipts, holds Rev, and lets a new utterance resume', {timeout:5000},async t=>{
  const f=await harness(t);await f.enable();await f.utterance(1);
  const shanny=await f.event('speech.ready',{actor:'SHANNY'});await f.start(shanny);
  const revHeld=await f.event('speech.prepared',{actor:'REV'});
  const generation=f.media.info().cohost_gate.generation;
  assert.equal((await f.speech('speech-start',2)).status,200);
  assert.equal(f.media.info().cohost_gate.allow_audio,false);
  assert.ok(f.media.info().cohost_gate.generation>generation);
  await until(async()=>f.session.mode==='live'&&(await f.gateway.status()).epoch>shanny.epoch,'new native epoch');
  assert.equal((await f.receipt(shanny,'finished')).status,409,'old playback cannot commit into the new conversation');
  assert.equal((await f.native('/v1/audio/'+revHeld.id)).status,404,'held old Rev audio is revoked');
  assert.equal((await f.events()).events.some(row=>row.type==='speech.ready'&&row.id===revHeld.id),false);
  assert.equal(f.session.history.length,0);assert.equal(f.controller.counts.replies,0);
  assert.equal(f.media.info().presentation_visible,true,'human interruption preserves the seated stage');
  await f.speech('speech-end',2);assert.equal((await f.audio(2)).body.accepted,true);
  const fresh=await f.event('speech.ready',{after:shanny.seq,actor:'SHANNY'});await f.start(fresh);
  await f.receipt(fresh,'finished');
  const rev=await f.event('speech.ready',{after:fresh.seq,actor:'REV'});await f.start(rev);await f.receipt(rev,'finished');
  await until(()=>f.controller.state==='listening'&&f.controller.counts.replies===1,'fresh response after interruption');
  assert.equal(f.donationCalls,0);assert.equal(f.writerCalls.length,2);assert.deepEqual(f.nativeErrors,[]);
});

test('real cohost STOP prevents late ASR and late writer responses from reviving audio', {timeout:5000},async t=>{
  const f=await harness(t);const asr=deferred();f.setRecognizer(()=>asr.promise);
  await f.enable();const oldScope=f.controller.sessionId;
  await f.speech('speech-start',1);await f.speech('speech-end',1);
  const upload=f.audio(1);await until(()=>f.whisperCalls.length===1,'pending ASR');
  assert.equal((await f.send({action:'stop'})).status,200);
  asr.resolve({final:true,text:'PRIVATE_LATE_ASR'});
  const discarded=await upload;assert.equal(discarded.body.accepted,false);
  assert.equal(f.controller.enabled,false);assert.equal(f.writerCalls.length,0);
  assert.equal((await f.send({action:'cohost-event',cohost_session:oldScope,event:'heartbeat'})).status,409);
  assert.equal((await f.events()).events.filter(row=>row.type==='speech.ready').length,0);
  assert.equal((await f.gateway.status()).muted,true);

  f.setRecognizer(async()=>({final:true,text:'PRIVATE_NEW_INPUT'}));
  const model=deferred();f.setWriter(()=>model.promise);
  await f.enable();await f.utterance(1);await until(()=>f.writerCalls.length===1,'pending writer');
  assert.equal((await f.send({action:'stop'})).status,200);
  model.resolve(JSON.stringify(plan));await delay(45);
  assert.equal(f.controller.enabled,false);assert.equal(f.session.mode,'muted');
  assert.equal(f.voiceCalls.length,0);assert.equal(f.session.history.length,0);
  assert.equal((await f.events()).events.filter(row=>row.type==='speech.ready').length,0);
  assert.equal(f.media.info().presentation_visible,false);
  const safeStatus=JSON.stringify(await f.status());
  for(const marker of ['PRIVATE_LATE_ASR','PRIVATE_NEW_INPUT','PRIVATE_E2E_CHARACTER_NOTES'])
    assert.equal(safeStatus.includes(marker),false);
  await until(async()=>(await readdir(f.scratch)).length===0,'cancelled WAV cleanup');
  assert.deepEqual(f.nativeErrors,[]);
});
