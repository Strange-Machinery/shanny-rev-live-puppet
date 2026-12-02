import {CohostMicrophone,wavBase64} from './cohost-mic.js';

const states={listening:'Listening for you.',hearing:'Listening — you have the floor.',
  speaking:'The characters are replying. Speak to interrupt.',
  human_speaking:'Listening — you have the floor.',transcribing:'Understanding your last sentence…',
  thinking:'The characters are preparing a reply…',generating:'The characters are preparing a reply…',
  responding:'The characters are replying. Speak to interrupt.',holding:'Waiting for a quiet moment.',
  interrupted:'Interrupted. Listening for your next sentence.'};

export function attachCohostPanel({api,stopLegacyCapture=()=>{},sendKeepalive,
  document=globalThis.document,window=globalThis.window,onChange=()=>{},
  createMicrophone=options=>new CohostMicrophone(options),timers=globalThis}={}){
  const $=id=>document.getElementById(id);
  let revision=0,session=null,microphone=null,starting=false,online=false,remoteActive=false,
    supported=false,heartbeat=null,heartbeatPending=false,upload=null,lastUtterance=null,
    controls=Promise.resolve();
  const status=text=>{$('cohost-status').textContent=text;};
  const current=(r,s)=>revision===r&&session===s&&Boolean(session);
  const send=(body,signal)=>api('action',body,signal);
  const buttons=()=>{
    $('cohost-start').disabled=!online||!supported||starting||Boolean(session)||remoteActive;
    $('cohost-mute').disabled=!starting&&!session;
    $('cohost-controls').dataset.active=String(starting||Boolean(session)||remoteActive);
    onChange();
  };
  function stop({notify=true,reason='muted',keepalive=false}={}){
    const previous=session,wasStarting=starting;
    revision++;session=null;starting=false;remoteActive=false;lastUtterance=null;
    timers.clearInterval(heartbeat);heartbeat=null;heartbeatPending=false;
    upload?.abort();upload=null;microphone?.stop();microphone=null;controls=Promise.resolve();
    status(reason==='lost'?'Microphone or connection lost. Start live cohost again when ready.':
      reason==='stopped'?'Live cohost stopped. Microphone off.':'Microphone off. Press Start live cohost to listen again.');
    buttons();
    if(notify&&(previous||wasStarting)){
      const body={action:'cohost-disable',...(previous?{cohost_session:previous}:{})};
      if(keepalive&&sendKeepalive)void Promise.resolve(sendKeepalive(body)).catch(()=>{});
      else void send(body,AbortSignal.timeout(3000)).catch(()=>{});
    }
  }
  function lost(r,s){
    if(!current(r,s))return;
    void send({action:'cohost-event',cohost_session:s,event:'microphone-lost'},AbortSignal.timeout(3000)).catch(()=>{});
    stop({notify:false,reason:'lost'});
  }
  function control(event,r,s){
    if(!current(r,s))return;
    if(event.event==='speech-start'){
      upload?.abort();upload=null;lastUtterance=event.utterance_id;status(states.hearing);
    }else status(states.transcribing);
    // Small control messages stay ordered. Audio/Whisper never blocks speech-start.
    controls=controls.then(()=>{
      if(!current(r,s))return;
      return send({action:'cohost-event',cohost_session:s,...event},AbortSignal.timeout(3000));
    }).catch(()=>lost(r,s));
  }
  function audio(data,r,s){
    const afterControls=controls;
    void afterControls.then(async()=>{
      if(!current(r,s)||lastUtterance!==data.utterance_id)return;
      const controller=new AbortController();upload=controller;
      try{
        await send({action:'cohost-audio',cohost_session:s,utterance_id:data.utterance_id,
          sequence:data.sequence,audio:wavBase64(data)},controller.signal);
      }catch(error){
        if(!controller.signal.aborted&&current(r,s)&&lastUtterance===data.utterance_id)lost(r,s);
      }finally{if(upload===controller)upload=null;}
    }).catch(()=>lost(r,s));
  }
  async function beat(r,s){
    if(!current(r,s)||heartbeatPending)return;
    heartbeatPending=true;
    try{await send({action:'cohost-event',cohost_session:s,event:'heartbeat'},AbortSignal.timeout(2500));}
    catch{lost(r,s);}finally{if(current(r,s))heartbeatPending=false;}
  }
  async function start(){
    if(!online||!supported||starting||session||remoteActive)return;
    const r=++revision;starting=true;stopLegacyCapture();status('Opening your microphone…');buttons();
    const mic=createMicrophone({
      onEvent:event=>control(event,r,session),onAudio:data=>audio(data,r,session),
      onOverflow:event=>status(event.completed?'That turn was too long. Try a shorter sentence.':
        'That turn is too long. Finish speaking, then try a shorter sentence.'),
      onLost:()=>{if(session)lost(r,session);else if(revision===r)stop({reason:'lost'});}
    });
    microphone=mic;
    try{
      if(!await mic.start({deviceId:$('device').value})||revision!==r)return;
      // Permission reveals device names. Populate the shared selector so the
      // next start can use another input without requiring a separate test.
      const devices=await mic.devices?.().catch(()=>[])||[];
      if(revision!==r)return;
      if(devices.length){
        const select=$('device'),selected=select.value;
        const rows=[{deviceId:'',label:'Default microphone'},...devices];
        select.replaceChildren(...rows.map(device=>{const option=document.createElement('option');
          option.value=device.deviceId;option.textContent=device.label||'Microphone';return option;}));
        select.value=selected;
      }
      status('Starting the cohosts…');
      const result=await send({action:'cohost-enable'},AbortSignal.timeout(20000));
      if(revision!==r){
        if(result?.cohost_session)void send({action:'cohost-disable',cohost_session:result.cohost_session},AbortSignal.timeout(3000)).catch(()=>{});
        return;
      }
      if(result?.enabled!==true||typeof result.cohost_session!=='string'||!result.cohost_session)
        throw new Error('Cohost session unavailable');
      session=result.cohost_session;starting=false;remoteActive=false;controls=Promise.resolve();
      mic.activate();status(states.listening);buttons();
      const s=session;heartbeat=timers.setInterval(()=>void beat(r,s),1000);void beat(r,s);
    }catch{
      if(revision!==r)return;
      stop({notify:true});
      status('Live cohost could not start. Check microphone permission and the producer connection.');
    }
  }
  function update(snapshot,{online:connected=true,generation=revision}={}){
    online=connected;
    // A poll begun before Start/STOP cannot undo the newer local decision.
    if(connected&&generation!==revision){buttons();return;}
    const state=snapshot?.cohost;
    supported=Boolean(state)&&state.available!==false&&state.configured!==false;
    if(!online){if(session||starting)stop({reason:'lost'});buttons();return;}
    if(session){
      if(!state?.enabled||state.cohost_session!==session){
        stop({notify:false,reason:state?.error_code==='microphone_disconnected'?'lost':'stopped'});return;
      }
      if(state.error_code==='transcription_failed')status('That turn was not understood. Please try again.');
      else if(state.error_code==='response_expired')status('That reply took too long and was cancelled. Listening for you.');
      else if(states[state.state])status(states[state.state]);
    }else if(!starting){
      remoteActive=Boolean(state?.enabled);
      if(remoteActive)status('Live cohost is running in another control page. STOP ends it.');
      else if(!supported)status('Live cohost needs to be configured on the producer computer.');
    }
    buttons();
  }
  function interrupt(){upload?.abort();upload=null;lastUtterance=null;microphone?.interrupt();
    if(session)status(states.interrupted);}
  $('cohost-start').onclick=()=>void start();
  $('cohost-mute').onclick=()=>stop();
  window.addEventListener('offline',()=>{online=false;stop({reason:'lost'});});
  window.addEventListener('pagehide',()=>stop({keepalive:true,reason:'stopped'}));
  buttons();
  return {start,stop,update,interrupt,get active(){return starting||Boolean(session)||remoteActive;},
    get starting(){return starting;},get generation(){return revision;}};
}
