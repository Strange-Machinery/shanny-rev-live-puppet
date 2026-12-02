import {StagePlayer} from './stage-player.js';
import {HttpStagePlayer} from './http-stage-player.js';
import {attachCohostPanel} from './cohost-panel.js';
const $=id=>document.getElementById(id);
const key=new URLSearchParams(location.hash.slice(1)).get('key')||'';
history.replaceState(null,'',location.pathname);
const stageOptions={video:$('stage-preview'),key,onStatus:text=>$('stage-status').textContent=text,onStats:s=>{
  $('stage-quality').textContent=[s.width&&s.height?s.width+' × '+s.height:'',s.fps?Math.round(s.fps)+' fps':'',s.codec||'',Number.isFinite(s.rtt_ms)?'Network round trip '+Math.round(s.rtt_ms)+' ms':''].filter(Boolean).join(' · ');
}};
let stage=new StagePlayer(stageOptions);
$('connect-stage').onclick=async()=>{
  try{
    const config=await api('http-stage/config');
    if(config.enabled&&!(stage instanceof HttpStagePlayer)){
      await stage.close({permanent:true});stage=new HttpStagePlayer({...stageOptions,viewerRole:'preview'});
    }
    await stage.connect();
  }catch(error){$('stage-status').textContent=error.message;}
};
$('stage-sound').onclick=async()=>{const video=$('stage-preview');video.muted=!video.muted;try{await video.play();$('stage-sound').textContent=video.muted?'Enable preview sound':'Mute preview sound';}catch{$('stage-status').textContent='Connect the preview first.';}};
$('copy-obs').onclick=async()=>{try{const result=await api('obs-link');try{await navigator.clipboard.writeText(result.url);$('stage-status').textContent='OBS link copied. Paste into a 1920 × 1080 Browser source.';}catch{$('obs-link').hidden=false;$('obs-link').value=result.url;$('obs-link').select();$('stage-status').textContent='Copy this link into your OBS Browser source.';}}catch(error){$('stage-status').textContent=error.message;}};
window.addEventListener('pagehide',()=>void stage.close());
let revision=0,request=null,stream=null,context=null,recording=false,starting=false,chunks=[],frames=0,timer=null,online=false,donationsEnabled=false,stageBusy=false,stageAvailable=false,lastQueueDepth=0;
let cohostPanel;
async function api(path,body,signal){const response=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal,redirect:'error',cache:'no-store'});const result=await response.json();if(!response.ok)throw new Error(result.error||'Connection failed');return result;}
function cohostLocks(){
  const locked=Boolean(cohostPanel?.active);
  for(const id of ['donate','replay','mic'])$(id).disabled=!online||locked;
  $('device').disabled=locked;
  if(locked)for(const id of ['donation-enable','rain-now','play-animation'])$(id).disabled=true;
}
cohostPanel=attachCohostPanel({api,onChange:cohostLocks,
  stopLegacyCapture:()=>{revision++;request?.abort();stopCapture();chunks=[];frames=0;},
  sendKeepalive:body=>fetch('/api/action',{method:'POST',headers:{Authorization:'Bearer '+key,
    'Content-Type':'application/json'},body:JSON.stringify(body),keepalive:true})});
async function openStagePage(path,field='url'){
  const page=window.open('about:blank','_blank');
  if(page)page.opener=null;
  try{const result=await api(path);if(page)page.location.href=result[field];
    else{$('obs-link').hidden=false;$('obs-link').value=result[field];$('obs-link').select();}}
  catch(error){page?.close();$('stage-status').textContent=error.message;}
}
$('open-http-show').onclick=()=>void openStagePage('http-stage-link','watch_url');
$('open-http-source').onclick=()=>void openStagePage('http-stage-source-link');
void api('http-stage/config').then(config=>{
  $('http-stage-tools').hidden=!config.enabled;
  $('open-http-source').hidden=!config.can_publish;
}).catch(()=>{});
function stopCapture(){recording=false;starting=false;clearTimeout(timer);stream?.getTracks().forEach(track=>track.stop());stream=null;void context?.close();context=null;$('mic').textContent='Test microphone';}
function stop(){revision++;request?.abort();stopCapture();cohostPanel.stop({notify:false,reason:'stopped'});chunks=[];frames=0;donationsEnabled=false;
 $('result').textContent='Stopped. Microphone off.';void api('action',{action:'stop'}).catch(()=>{});
}
async function donationAction(action){
 try {
  if(cohostPanel.active)throw new Error('Mute live cohost before changing donation reactions.');
  const result=await api('action',{action,make_it_rain:$('make-it-rain').checked});
  donationsEnabled=Boolean(result.enabled);showDonations(result);
 } catch(error){$('donation-status').textContent=error.message;}
}
function showDonations(d){
 if(!d)return;
 donationsEnabled=Boolean(d.enabled);
 lastQueueDepth=Math.max(0,Number(d.pending)||0)+Math.max(0,Number(d.inflight)||0);
 const labels={youtube:'YouTube',streamlabs:'Streamlabs',streamelements:'StreamElements'};
 const states=Object.entries(d.providers||{}).map(([p,v])=>(labels[p]||p)+': '+(v==='not_configured'?'needs connection':v)).join(' · ');
 const intake=d.intake_diagnostics;
 const counters=Object.values(intake?.counts||{});
 const observed=counters.reduce((n,c)=>n+(c.observed||0),0);
 const accepted=counters.reduce((n,c)=>n+(c.accepted||0),0);
 const ignored=counters.reduce((n,c)=>n+(c.ignored||0),0);
 // A Streamlabs/SE dashboard "test alert" may only reach their widget and
 // never deliver an authenticated paid-event packet to OUR socket. Make
 // that visible without exposing donor names, amounts or private tokens.
 const diagnostics=observed?' · Provider packets '+observed+
  ' · accepted '+accepted+' · ignored '+ignored:
  ' · No paid-source packets observed yet';
 $('donation-status').textContent=(d.enabled?'Automatic reactions ENABLED':'Automatic reactions OFF')+
  (d.pending?' · '+d.pending+' waiting':'')+(states?' · '+states:'')+
  diagnostics+(d.error?' · '+d.error:'');
 $('donation-enable').disabled=!online||d.enabled||d.requires_setup;
 $('donation-stop').disabled=!online||!d.enabled;
}
async function run(action,extra={}){if(cohostPanel.active){$('result').textContent='Mute live cohost before starting a separate test.';return;}const captured=revision;request=new AbortController();$('result').textContent='Preparing voices and reactions…';try{const result=await api('action',{action,make_it_rain:$('make-it-rain').checked,...extra},request.signal);if(captured===revision)$('result').textContent=(result.transcript?'You said: '+result.transcript+'\n\n':'')+result.message;}catch(error){if(captured===revision)$('result').textContent=error.message;}}
function encodeAudio(){const buffer=new ArrayBuffer(44+frames*2),view=new DataView(buffer);const ascii=(offset,text)=>[...text].forEach((c,i)=>view.setUint8(offset+i,c.charCodeAt(0)));ascii(0,'RIFF');view.setUint32(4,buffer.byteLength-8,true);ascii(8,'WAVE');ascii(12,'fmt ');view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,48000,true);view.setUint32(28,96000,true);view.setUint16(32,2,true);view.setUint16(34,16,true);ascii(36,'data');view.setUint32(40,frames*2,true);let n=44;for(const chunk of chunks)for(const sample of chunk){view.setInt16(n,Math.max(-32768,Math.min(32767,Math.round(sample*32767))),true);n+=2;}const bytes=new Uint8Array(buffer);let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(binary);}
function finish(){if(!recording)return;stopCapture();const audio=encodeAudio();chunks=[];frames=0;void run('microphone',{audio});}
async function microphone(){if(recording){finish();return;}if(starting||!online||cohostPanel.active)return;starting=true;const captured=revision;try{const input=await navigator.mediaDevices.getUserMedia({audio:{deviceId:$('device').value?{exact:$('device').value}:undefined,channelCount:1,echoCancellation:true},video:false});if(captured!==revision){input.getTracks().forEach(track=>track.stop());return;}stream=input;context=new AudioContext({sampleRate:48000});await context.audioWorklet.addModule('/mic-worklet.js');if(captured!==revision)return;await context.resume();if(captured!==revision)return;const source=context.createMediaStreamSource(stream),node=new AudioWorkletNode(context,'microphone-collector');chunks=[];frames=0;recording=true;starting=false;node.port.onmessage=event=>{if(!recording||captured!==revision)return;const chunk=event.data.slice(0,Math.max(0,1440000-frames));chunks.push(chunk);frames+=chunk.length;if(frames>=1440000)finish();};source.connect(node);const mute=context.createGain();mute.gain.value=0;node.connect(mute);mute.connect(context.destination);$('mic').textContent='Finish recording';$('result').textContent='Speak now, then click Finish recording.';timer=setTimeout(finish,30000);const devices=await navigator.mediaDevices.enumerateDevices();if(captured===revision){const selected=$('device').value;$('device').replaceChildren(new Option('Default microphone',''));for(const device of devices.filter(d=>d.kind==='audioinput'&&!/stereo mix|what u hear|loopback|obs/i.test(d.label)))$('device').append(new Option(device.label||'Microphone',device.deviceId));$('device').value=selected;}}catch(error){stopCapture();$('result').textContent='Microphone unavailable. Check browser permission and the selected input. '+error.message;}}
$('donate').onclick=()=>void run('donate',{text:$('text').value});$('replay').onclick=()=>void run('transcript',{text:$('text').value});$('mic').onclick=()=>void microphone();$('stop').onclick=stop;
$('donation-enable').onclick=()=>void donationAction('donation-enable');
$('donation-stop').onclick=()=>void donationAction('donation-stop');
$('rain-now').onclick=async()=>{
 $('rain-now').disabled=true;
 $('rain-now-status').textContent='Starting the paired money-rain choreography…';
 try {
   const result=await api('action',{action:'rain-now'});
   $('rain-now-status').textContent=result.status==='accepted'
     ?'MAKE IT RAIN! Shanny and Rev are performing the full native paired choreography.'
     :'Manual celebration was not accepted.';
 }catch(error){$('rain-now-status').textContent=error.message;}
};
$('shut-up').onclick=()=>{
 revision++;request?.abort();stopCapture();cohostPanel.interrupt();
 $('result').textContent='Interrupting the current characters…';
 void api('action',{action:'silence'}).then(result=>{
  $('result').textContent=result.waiting_for_tts?'Silent. Waiting for the next TTS.':'Silenced. Automatic reactions are off.';
  if(result.providers)showDonations(result);
 }).catch(error=>$('result').textContent=error.message);
};
$('make-it-rain').onchange=()=>{
 if(donationsEnabled)void donationAction('donation-mode');
};
window.addEventListener('offline',()=>{stageAvailable=false;$('rain-now').disabled=true;if(!donationsEnabled)stop();});
window.addEventListener('pagehide',()=>{stopCapture();
 // The OBS Browser source and opted-in feed outlive this control page.
 if(!donationsEnabled)void fetch('/api/action',{method:'POST',
   headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
   body:JSON.stringify({action:'stop'}),keepalive:true}).catch(()=>{});
});
let polling=false;async function status(){if(polling)return;polling=true;const cohostGeneration=cohostPanel.generation;try{const s=await api('status');online=true;cohostPanel.update(s,{online:true,generation:cohostGeneration});stageBusy=Boolean(s.busy);stageAvailable=Boolean(s.media?.available);showDonations(s.donations);$('status').textContent='Connected to producer · '+(s.real_characters?'Real characters · Blackout Shanny':'Testing fixtures')+' · '+(s.whisper?'Whisper ready':'Whisper unavailable');if(s.real_characters){
  const micro=s.microdirector;
  if(s.cohost?.enabled){
    const route=s.cohost.provider?.last_route==='qwen-fallback'
      ?'Emergency Qwen fallback used for the last reply':'Skyfall dialogue';
    $('service-note').textContent='Live cohost · '+route+' · Speak to interrupt. Your microphone input stays private.';
  }else if(micro?.enabled){
    const counts=Object.fromEntries(['SHANNY','REV'].map(actor=>[actor,(micro.available_delivery_codes?.[actor]||[]).length]));
    const voiceSamples=Object.values(micro.qualified_samples_by_code||{}).reduce((total,actor)=>
      total+Object.values(actor).reduce((subtotal,count)=>subtotal+(Number(count)||0),0),0);
    const flags=micro.source_echo_flags||{};
    const backend=s.qwen_backend||{};
    const route=backend.preferred==='v620'?
      'V620 27B preferred · last writer '+(backend.last_route||'none')+
      ' · V620 '+(backend.remote_state||'unverified')+
      ' · MSI fallbacks '+(backend.fallback_count||0)+
      (backend.last_reason&&backend.last_reason!=='none'?' ('+backend.last_reason+')':'')+' · ':
      'MSI CPU Qwen local · ';
    if(micro.live_profile==='msi-blackout-gold-v01'){
      $('service-note').textContent='MSI BLACKOUT GOLD · ORIGINAL 2B WRITING DIRECTOR · '+route+
        'full private character treatment · '+
        (micro.approved_examples_count||0)+' approved dialogue examples · '+
        'short 8–16 word comic turns · one-sentence validation · '+
        'no hashed emotional lane or injected lore · '+
        (Number.isFinite(s.latency?.model_ms)?'Last Qwen '+Math.round(s.latency.model_ms)+' ms · ':'')+
        'model output not proven funny until producer listens.';
    }else $('service-note').textContent='Microdirector ACTIVE · '+route+counts.SHANNY+'/20 Shanny categories, '+counts.REV+'/23 Rev categories · '+voiceSamples+
      ' verified episode samples · '+(micro.lore_index?.hooks||0)+' lore families · '+
      (micro.lore_index?.aliases||0)+' keyword aliases · '+
      (micro.topic_focus==='superchat-only-v1'?'Superchat focus ON (no legacy topic notes) · ':'Legacy topic prompt · ')+
      (backend.preferred==='v620'?'one approved dialogue (V620→MSI failover) · ':'one Qwen pass · ')+(micro.response_schema==='named-character-slots-v2'?
        'Shanny/Rev identity-locked slots · natural dialogue · ':
        micro.response_schema==='fixed-speaker-slots-v1'?
        'fixed speaker slots / named reader · ':'legacy reply schema · ')+
      (micro.spoken_line_validator==='natural-punctuation-v2'?'natural speech gate v2 · ':'')+
      (micro.qwen_budget?.timeout_ms?'Qwen budget '+(micro.qwen_budget.timeout_ms/1000)+'s · ':'')+
      (Number.isFinite(s.latency?.model_ms)?'Last Qwen '+Math.round(s.latency.model_ms)+' ms · ':'')+
      'Blackout Shanny '+
      Math.round(100*(micro.shanny_blackout?.overt_pressure_target||0.65))+'% hot target (anger / disgust / self-victim tears). '+
      (s.last_audience_address?
       'Last input: '+s.last_audience_address.target+' addressed'+
       (s.last_audience_address.read_by?' · read aloud by '+s.last_audience_address.read_by:'')+' · ':'')+
      (flags.old_notes_contain_food_theme||flags.legacy_examples_contain_food_theme||flags.recent_spoken_food_echo||
      flags.old_notes_contain_no_means_no||flags.legacy_examples_contain_bread_or_refusal?
      'Historical repetition cues detected in private inputs; review those sources if off-topic dialogue recurs.':'No known stale refusal/bread phrases detected in private inputs.');
  } else $('service-note').textContent='Real Qwen, character voices and Unity run on the producer computer. No YouTube livestream is needed. Use Connect preview to watch and hear the stage.';
  if(s.media?.presentation_visible&&s.media?.presentation_mode==='rain'){
    const listeners=Number(s.media.obs_viewers)||0;
    const state=s.media.rain_audio||'pending';
    $('rain-now-status').textContent=listeners
      ?'Rain audio in OBS: '+state+' · use OBS Browser Source sound, not the producer preview.'
      :'No OBS Browser Source connected: the Unity dance is visible but the rain soundtrack only plays inside the approved OBS HUD.';
  }
$('dialogue').textContent=s.error||s.history.map(row=>row.actor+': '+row.text).join('\n\n');}}catch(error){if(online&&!donationsEnabled)stop();online=false;cohostPanel.update(null,{online:false});$('status').textContent='Producer unavailable. Ask them to start sharing, then reopen your launcher.';}finally{polling=false;for(const id of ['donate','replay','mic'])$(id).disabled=!online;$('rain-now').disabled=!online||stageBusy||!stageAvailable||Boolean(donationsEnabled&&lastQueueDepth>0);cohostLocks();}}
void status();setInterval(()=>void status(),3000);
let catalog={revision:'',items:[]};
function options(id,values){$(id).replaceChildren(...values.map(value=>new Option(value.label||value,value.value||value)));}
function actorRows(){return catalog.items.filter(row=>row.target===$('actor').value);}
function categories(){options('category',[...new Set(actorRows().map(row=>row.category))].sort());contexts();}
function contexts(){options('context',[...new Set(actorRows().filter(row=>row.category===$('category').value).flatMap(row=>row.contexts))].sort());gestures();}
function gestures(){options('gesture',actorRows().filter(row=>row.category===$('category').value&&row.contexts.includes($('context').value)).map(row=>({label:row.label+(row.playable?'':' — unavailable'),value:row.id})));selectedGesture();}
function selectedGesture(){const row=actorRows().find(row=>row.id===$('gesture').value);$('play-animation').disabled=!online||!row?.playable;if(cohostPanel.active)$('play-animation').disabled=true;$('animation-status').textContent=row?(row.playable?'Ready for '+$('actor').selectedOptions[0].text:row.reason):(catalog.message||'MotionLab has not supplied entries yet.');}
$('animations').ontoggle=async()=>{if(!$('animations').open)return;try{catalog=await api('animations');categories();}catch(error){$('animation-status').textContent=error.message;}};
$('actor').onchange=categories;$('category').onchange=contexts;$('context').onchange=gestures;$('gesture').onchange=selectedGesture;
$('play-animation').onclick=()=>void run('animate',{id:$('gesture').value,target:$('actor').value,context:$('context').value,catalogRevision:catalog.revision});
