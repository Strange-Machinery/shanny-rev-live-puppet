import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {createStageMedia} from '../src/stage-media.mjs';
import {createHttpStageMedia} from '../src/http-stage-media.mjs';
import {HttpStagePlayer} from '../src/remote-web/http-stage-player.js';
import {StagePlayer} from '../src/remote-web/stage-player.js';
import {LocalMediaPublisher} from '../src/remote-web/local-media-publisher.js';
import {sanitizePresentation} from '../src/remote-web/http-stage-protocol.js';
import {popupView} from '../src/remote-web/popup-view.js';

const gate=(generation,allow_audio=true,enabled=true)=>({enabled,generation,allow_audio});
const presentation=(cohost_gate,extra={})=>({available:true,presentation_visible:true,
  presentation_mode:'seated',presentation_nonce:'persistent-cohosts',popup:{type:'cohost'},
  caption:{actor:'SHANNY',text:'A spoken character line.'},
  ...(cohost_gate===undefined?{}:{cohost_gate}),...extra});

test('native cohost gate is private-field-free, preserves visible stage and never restarts its transport',async t=>{
  const token='cohost-native-media-test-key'.repeat(3);
  let stops=0;
  const media=await createStageMedia({token,onStop:()=>stops++});
  t.after(()=>media.close());
  async function post(route,body){
    const response=await fetch(media.url+route,{method:'POST',headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200);return response.json();
  }
  await post('/poll',{state:'ready'});
  assert.equal('cohost_gate' in media.info(),false,'legacy sessions do not invent a gate');
  media.setCohostGate(gate(1,false));
  media.setPopup({type:'cohost',message:'PRIVATE TRANSCRIPT',donor:'PRIVATE NAME'});
  const showing=media.animate({id:'seated_response',targets:['SHANNY','REV']});
  const poll=await post('/poll',{state:'ready'});
  await post('/command-receipt',{id:poll.commands[0].id,accepted:true});await showing;
  const viewer=media.viewer({action:'media-open',viewer_role:'obs'});
  const before=media.info();
  media.setCohostGate(gate(1,true));
  media.setCohostGate(gate(2,false));
  const publicState=media.viewer({action:'media-poll',id:viewer.id});
  assert.deepEqual(publicState.cohost_gate,gate(2,false));
  assert.deepEqual(publicState.popup,{type:'cohost'});
  assert.equal(publicState.presentation_visible,true);
  assert.equal(publicState.control_epoch,before.control_epoch);
  assert.equal(publicState.presentation_nonce,before.presentation_nonce);
  assert.equal(stops,0);
  assert.equal(JSON.stringify(publicState).includes('PRIVATE'),false);
  assert.deepEqual(popupView(publicState),{visible:true,kind:'hotmic',heading:'LIVE COHOSTS',donor:'',amount:'',message:''});
  for(const invalid of [{...gate(2),transcript:'PRIVATE'},gate(-1),gate(1),
    {...gate(2),generation:1.5},{...gate(2),allow_audio:'yes'}])
    assert.throws(()=>media.setCohostGate(invalid));
  assert.deepEqual(media.info().cohost_gate,gate(2,false));
  publicState.cohost_gate.allow_audio=true;
  assert.equal(media.info().cohost_gate.allow_audio,false,'viewer payload cannot mutate control');
  assert.throws(()=>media.viewer({action:'cohost-gate',id:viewer.id,...gate(99)}),/Unsupported/);
});

test('HTTP live gate changes independently of recorded metadata without revoking the publisher',async t=>{
  let process;
  const media=createHttpStageMedia({enabled:true,spawn:()=>{
    process=new EventEmitter();process.stdin=new PassThrough();process.stdout=new PassThrough();process.stderr=new PassThrough();
    process.kill=()=>{process.killed=true;queueMicrotask(()=>process.emit('close'));};return process;
  }});
  t.after(()=>media.close());
  const source=media.openPublisher({mime_type:'video/webm'});
  const viewer=media.openReceiver({viewer_role:'obs'});
  media.setCohostGate(gate(4,true));
  media.setPresentation({...source,media_time:0,presentation:{...presentation(gate(4,true)),
    transcript:'PRIVATE INPUT',cohost_gate:{...gate(4,true),transcript:'PRIVATE INPUT'}}});
  media.setCohostGate(gate(5,false));
  const manifest=media.manifest({viewer_id:viewer.viewer_id});
  assert.equal(manifest.stream_epoch,source.stream_epoch);
  assert.equal(media.info().publisher_active,true);
  assert.equal(process.killed,undefined);
  assert.deepEqual(manifest.cohost_gate,gate(5,false));
  assert.deepEqual(manifest.presentation_events[0].presentation.cohost_gate,gate(4,true));
  assert.equal(JSON.stringify(manifest).includes('PRIVATE'),false);
  assert.throws(()=>media.setCohostGate(gate(4)),/Stale/);
  assert.throws(()=>media.setCohostGate({...gate(5),private_token:'secret'}),/Invalid/);
  assert.equal(media.info().stream_epoch,source.stream_epoch);
});

function receiver(){
  const video={muted:false,currentTime:.25,paused:false,readyState:4};
  const statuses=[];
  const player=new HttpStagePlayer({video,key:'viewer-test',autoReconnect:false,
    MediaSourceClass:{isTypeSupported:()=>true},fetchImpl:async()=>{},
    onPresentation:(visible,status)=>{
      // Even an older callback that always unmutes visible video cannot
      // override the receiver's independent authoritative gate.
      video.muted=!visible;statuses.push(status);
    }});
  player.connected=true;
  const manifest=(current,events)=>({state:'live',stream_epoch:'stream-one',
    mime_type:'video/mp4; codecs="avc1.42C028,mp4a.40.2"',audio_present:true,fragments:[],
    ...(current===undefined?{}:{cohost_gate:current}),presentation_events:events});
  player.manifest=manifest(gate(1,true),[{media_time:0,presentation:presentation(gate(1,true))}]);
  return {player,video,statuses,manifest};
}

test('HTTP barge-in immediately mutes old buffered generations and waits for matching recorded permission',()=>{
  const f=receiver();
  f.player.emitTimeline(f.video.currentTime);
  assert.equal(f.video.muted,false);
  const old=f.player.manifest.presentation_events;
  f.player.acceptManifest(f.manifest(gate(2,false),old));
  assert.equal(f.video.muted,true,'live VAD mute must apply before a decode/sample callback');
  assert.equal(f.statuses.at(-1).presentation_visible,true,'actors remain visible');
  assert.equal(f.statuses.at(-1).caption,null,'stale buffered captions do not answer Buff either');
  f.player.acceptManifest(f.manifest(gate(2,true),old));
  assert.equal(f.video.muted,true,'new response permission cannot release old buffered speech');
  const events=[...old,{media_time:1,presentation:presentation(gate(2,false))},
    {media_time:2,presentation:presentation(gate(2,true))}];
  f.player.acceptManifest(f.manifest(gate(2,true),events));
  f.video.currentTime=1.25;f.player.emitTimeline(f.video.currentTime);
  assert.equal(f.video.muted,true,'recorded mute still applies after the live gate opens');
  f.video.currentTime=2.25;f.player.emitTimeline(f.video.currentTime);
  assert.equal(f.video.muted,false);
  assert.equal(f.statuses.at(-1).cohost_audio_allowed,true);
  assert.equal(f.statuses.at(-1).caption.actor,'SHANNY');
  assert.equal(f.player.mediaGeneration,0,'no buffer flush or stream restart on gate changes');
});

test('switching cohost off cannot revive its buffer; matching disabled legacy media may play',()=>{
  const f=receiver(),old=f.player.manifest.presentation_events;
  f.player.acceptManifest(f.manifest(gate(2,true,false),old));
  assert.equal(f.video.muted,true);
  const legacy=presentation(gate(2,true,false),{popup:{type:'test',message:'Normal donation test'}});
  f.player.acceptManifest(f.manifest(gate(2,true,false),[...old,{media_time:1,presentation:legacy}]));
  f.player.emitTimeline(.8);assert.equal(f.video.muted,true);
  f.player.emitTimeline(1.2);assert.equal(f.video.muted,false);
  f.player.acceptManifest(f.manifest(undefined,[{media_time:0,presentation:legacy}]));
  assert.equal(f.video.muted,true,'a missing authoritative gate after configuration fails closed');
  f.player.acceptManifest(f.manifest({...gate(2,true,false),generation:'2'},[{media_time:0,presentation:legacy}]));
  assert.equal(f.video.muted,true);
});

test('pre-cohost legacy media preserves behavior, but partial or malformed cohost metadata cannot opt out',()=>{
  const f=receiver();
  const legacy=presentation(undefined,{popup:{type:'hotmic'}});
  f.player.manifest=f.manifest(undefined,[{media_time:0,presentation:legacy}]);
  f.player.emitTimeline(.25);assert.equal(f.video.muted,false);
  f.player.acceptManifest(f.manifest(gate(1,true),[{media_time:0,presentation:legacy}]));
  assert.equal(f.video.muted,true);
  f.player.acceptManifest(f.manifest(gate(1,true),[{media_time:0,presentation:presentation(null)}]));
  assert.equal(f.video.muted,true);
  const clean=sanitizePresentation({...presentation(gate(1)),transcript:'PRIVATE',
    popup:{type:'cohost',message:'PRIVATE'},cohost_gate:{...gate(1),text:'PRIVATE'}});
  assert.deepEqual(clean.popup,{type:'cohost'});assert.deepEqual(clean.cohost_gate,gate(1));
  assert.equal(JSON.stringify(clean).includes('PRIVATE'),false);
});

test('recording gain follows cohost permission independently of muted source monitoring',()=>{
  const publisher=new LocalMediaPublisher({video:{muted:true},key:'publisher-test',fetchImpl:async()=>{}});
  const voice={gain:{value:0}},rain={gain:{value:0}};
  publisher.programGains=[{gain:voice,kind:'voice'},{gain:rain,kind:'rain'}];
  publisher.setPresentation(presentation(gate(1,false)));
  assert.equal(voice.gain.value,0);assert.equal(rain.gain.value,0);
  publisher.setPresentation(presentation(gate(1,true)));
  assert.equal(voice.gain.value,1);
  publisher.setPresentation(presentation(gate(2,false)));
  assert.equal(voice.gain.value,0);
  publisher.setPresentation(presentation(undefined));
  assert.equal(voice.gain.value,0);
  publisher.setPresentation(presentation(gate(3,true,false)));
  assert.equal(voice.gain.value,0,'old cohost frame stays silent during disable');
  publisher.setPresentation(presentation(gate(3,true,false),{popup:{type:'hotmic'}}));
  assert.equal(voice.gain.value,1,'ordinary mode resumes through its new metadata');
  assert.equal(publisher.revision,0,'gain changes never restart the recorder');
});

test('visible cohosts stay muted during Buff speech and Enable sound cannot bypass the gate',async()=>{
  const original={connect:StagePlayer.prototype.connect,api:StagePlayer.prototype.api,
    document:globalThis.document,window:globalThis.window,history:globalThis.history,location:globalThis.location};
  const elements={};let player;const sent=[];
  class Element {
    constructor(){this.hidden=false;this.style={};this.dataset={};this.textContent='';
      this.muted=true;this.paused=true;this.readyState=4;this.currentTime=0;this.srcObject=null;}
    play(){this.paused=false;return Promise.resolve();}
    pause(){this.paused=true;}
    setAttribute(){}
  }
  const $=id=>elements[id]??(elements[id]=new Element());
  try {
    globalThis.document={getElementById:$};globalThis.window={addEventListener(){}};
    globalThis.history={replaceState(){}};globalThis.location={hash:'#key=PRIVATE',pathname:'/watch'};
    StagePlayer.prototype.connect=function(){player=this;this.pc={connectionState:'connected'};return Promise.resolve();};
    StagePlayer.prototype.api=async value=>{sent.push(value);return {accepted:true};};
    await import('../src/remote-web/stage-page.js?test=cohost-media-gate');
    player.onPresentation(true,presentation(gate(1,false)));
    await delay(0);
    assert.equal($('stank-popup').hidden,false);
    assert.equal($('stage').muted,true);
    assert.equal($('painted-strap').textContent,'LIVE COHOSTS');
    assert.equal($('donation-message').textContent,'');
    assert.equal($('subtitle-words').textContent,'');
    $('sound').onclick();assert.equal($('stage').muted,true);
    assert.equal(sent.length,0,'muted presentation does not pretend to be audible');
    player.onPresentation(true,presentation(gate(1,true)));await delay(0);
    assert.equal($('stage').muted,false);
    assert.equal(sent.filter(x=>x.action==='media-presented').length,1,
      'the unchanged persistent nonce can acknowledge its first audible turn');
    player.onPresentation(true,presentation(gate(2,false)));
    $('sound').onclick();assert.equal($('stage').muted,true);
    assert.equal($('stank-popup').hidden,false);
    player.onPresentation(true,presentation(undefined));assert.equal($('stage').muted,true);
  } finally {
    StagePlayer.prototype.connect=original.connect;StagePlayer.prototype.api=original.api;
    for(const name of ['document','window','history','location'])
      if(original[name]===undefined)delete globalThis[name];else globalThis[name]=original[name];
  }
});

test('a stalled WebRTC control poll times out and mutes the formerly audible view',{timeout:6000},async()=>{
  const fetchOriginal=globalThis.fetch;
  const video={muted:false,srcObject:{}};
  let signal;
  const player=new StagePlayer({video,key:'test',autoReconnect:false});
  player.id='viewer';player.pc={close(){}};
  globalThis.fetch=async(url,options)=>{
    if(JSON.parse(options.body).action==='media-close')return {ok:true,json:async()=>({})};
    signal=options.signal;
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  const keepAlive=setTimeout(()=>{},4500);
  try {
    await player.heartbeat(player.revision);
    assert.equal(signal.aborted,true);assert.equal(video.muted,true);
    assert.equal(player.pc,null);assert.equal(player.id,null);
  } finally {clearTimeout(keepAlive);globalThis.fetch=fetchOriginal;}
});
