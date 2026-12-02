import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const validId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(value);
const bounded=(value,fallback,min,max)=>Number.isFinite(value)?Math.max(min,Math.min(max,Math.round(value))):fallback;
function untilAbort(work,signal){
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(new Error('Cohost transcription cancelled'));
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>{signal.throwIfAborted();return work();})
      .then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
    if(signal.aborted)abort();
  });
}

/** Owns Buff's conversation floor. Model output never controls this state machine. */
export class LiveCohostController {
  constructor({session,director,pauseDonations=async()=>{},onGate=()=>{},now=Date.now,
    pause=delay,quietMs=250,leaseMs=5000,transcriptionMs=15000,replyStartMs=20000,
    maxSpeechMs=120000,autoTick=true}={}) {
    if(!session)throw new Error('A conversation session is required');
    Object.assign(this,{session,director,pauseDonations,onGate,now,pause});
    this.quietMs=bounded(quietMs,250,0,2000);
    this.leaseMs=bounded(leaseMs,5000,1000,15000);
    this.transcriptionMs=bounded(transcriptionMs,15000,1000,30000);
    this.replyStartMs=bounded(replyStartMs,20000,1000,60000);
    this.maxSpeechMs=bounded(maxSpeechMs,120000,15000,300000);
    this.enabled=false;this.state='off';this.sessionId=null;this.revision=0;
    this.generation=0;this.lastSequence=0;this.lastHeartbeat=0;
    this.utterance=null;this.life=null;this.interruption=null;this.closed=false;this.stopping=0;
    this.hostContext=[];this.completedSequence=0;this.errorCode=null;
    this.counts={utterances:0,replies:0,interruptions:0,stale:0,transcription_failures:0};
    this.gate={enabled:false,generation:0,allow_audio:true};
    if(autoTick){this.timer=setInterval(()=>void this.tick(),250);this.timer.unref?.();}
  }
  get available(){return Boolean(this.director&&this.session.whisper);}
  get active(){return this.enabled||this.state==='starting'||this.stopping>0;}
  status(){
    return {available:this.available,configured:Boolean(this.director),enabled:this.enabled,
      cohost_session:this.sessionId,state:this.state,muted:!this.enabled,
      human_speaking:Boolean(this.utterance&&this.utterance.ended===null),
      error_code:this.errorCode,provider:this.director?.status?.()||null,
      counts:{...this.counts},config:{quiet_ms:this.quietMs,heartbeat_ms:1000,
        lease_ms:this.leaseMs,max_audio_ms:15000,reply_start_ms:this.replyStartMs}};
  }
  setGate(allowAudio,{enabled=this.enabled,bump=false}={}){
    if(bump)this.generation++;
    this.gate={enabled,generation:this.generation,allow_audio:allowAudio};
    this.onGate({...this.gate});
  }
  current(u){return this.enabled&&this.utterance===u&&!u.abort.signal.aborted&&!this.life?.signal.aborted;}
  scoped(id){return this.enabled&&id===this.sessionId;}
  assertScope(id){if(!this.scoped(id)){this.counts.stale++;throw new Error('Cohost session is stopped or stale');}}
  async enable(){
    if(this.closed||!this.available)throw new Error('Configure local cohost dialogue and speech recognition first');
    if(this.active)throw new Error('A cohost microphone already owns the conversation');
    if(this.session.turn)throw new Error('Finish the current performance before starting cohost mode');
    const revision=++this.revision;
    this.state='starting';this.errorCode=null;this.sessionId=randomUUID();
    this.life=new AbortController();const signal=this.life.signal;
    this.session.cohostActive=true;
    const check=()=>{signal.throwIfAborted();if(revision!==this.revision||this.closed)throw new Error('Cohost start cancelled');};
    this.setGate(false,{enabled:true,bump:true});
    try {
      // The durable donation queue retains already accepted pending purchases.
      // Intake is not automatically restarted when the cohost session ends.
      await this.pauseDonations();check();
      // Revoke old speech without revoking the continuous video publisher.
      // Actual STOP/disable remains the full transport shutdown path.
      await this.session.silence({keepPresentation:true});check();
      await this.director.warmup?.({signal});check();
      if(this.session.mode!=='live')await this.session.arm();check();
      if(this.session.presentation){
        await this.session.presentation.begin({rain:false,popup:{type:'cohost'},signal});check();
      }
      this.enabled=true;this.lastHeartbeat=this.now();this.lastSequence=0;
      this.hostContext=[];this.completedSequence=0;this.state='listening';
      this.setGate(false);return this.status();
    }catch{
      if(revision===this.revision)await this.disable({reason:'start_failed'});
      throw new Error('Cohost could not start; check the local dialogue service and stage');
    }
  }
  async disable({cohost_session,reason='disabled'}={}){
    if(cohost_session!==undefined&&cohost_session!==this.sessionId)
      return {stale:true,...this.status()};
    if(!this.active&&reason==='disabled')return this.status();
    this.revision++;this.enabled=false;
    this.session.cohostActive=false;
    this.life?.abort();this.utterance?.abort.abort();
    this.utterance=null;this.sessionId=null;this.hostContext=[];this.completedSequence=0;
    this.state=['disabled','stop','closed'].includes(reason)?'off':'suspended';
    this.errorCode=this.state==='suspended'?reason:null;
    // A new generation also prevents buffered old cohost audio resurfacing
    // when a later ordinary donation starts on the same transport.
    this.setGate(true,{enabled:false,bump:true});
    this.session.history=this.session.history.filter(row=>row.source!=='cohost');
    this.stopping++;
    try{await this.session.stop();return this.status();}
    finally{this.stopping--;}
  }
  async silence(){
    if(!this.enabled)return this.status();
    this.utterance?.abort.abort();this.utterance=null;
    this.setGate(false,{bump:true});this.counts.interruptions++;
    await this.interrupt();
    if(this.enabled&&!this.utterance)this.state='listening';
    return {...this.status(),silenced:true,waiting_for_tts:this.enabled};
  }
  interrupt(){
    // Two overlapping session.silence() transitions would undo one another's
    // rearm. Repeated VAD starts share exactly one in-progress transition.
    if(this.interruption)return this.interruption;
    const revision=this.revision;
    const task=this.session.silence({keepPresentation:true}).then(()=>{
      if(this.enabled&&revision===this.revision&&this.session.mode!=='live')
        throw new Error('Character floor could not resume');
    }).catch(async()=>{
      if(this.enabled&&revision===this.revision)
        await this.disable({reason:'interruption_failed'}).catch(()=>{});
    }).finally(()=>{if(this.interruption===task)this.interruption=null;});
    this.interruption=task;return task;
  }
  async event({cohost_session,event,utterance_id,sequence}={}){
    this.assertScope(cohost_session);
    // An expired lease cannot be revived by a delayed heartbeat packet.
    if(this.now()-this.lastHeartbeat>this.leaseMs){
      await this.disable({reason:'microphone_disconnected'});
      throw new Error('Microphone connection expired; start cohost again');
    }
    if(event==='heartbeat'){this.lastHeartbeat=this.now();return {accepted:true};}
    if(event==='microphone-lost')return this.disable({cohost_session,reason:'microphone_disconnected'});
    if(!['speech-start','speech-end'].includes(event)||!validId(utterance_id)||
      !Number.isSafeInteger(sequence)||sequence<1)throw new Error('Invalid cohost speech event');
    if(event==='speech-start'){
      if(sequence===this.lastSequence&&this.utterance?.id===utterance_id)
        return {accepted:true,duplicate:true};
      if(sequence<=this.lastSequence){this.counts.stale++;return {accepted:false,stale:true};}
      this.utterance?.abort.abort();
      this.utterance={id:utterance_id,sequence,started:this.now(),ended:null,
        abort:new AbortController(),audioReceived:false,text:null,turnId:null,spoken:false};
      this.lastSequence=sequence;this.counts.utterances++;this.errorCode=null;
      this.state='hearing';this.setGate(false,{bump:true});
      this.counts.interruptions++;
      // silence invalidates native speech synchronously, before its first await.
      void this.interrupt();return {accepted:true};
    }
    const u=this.utterance;
    if(!u||u.id!==utterance_id||u.sequence!==sequence){this.counts.stale++;return {accepted:false,stale:true};}
    if(u.ended!==null)return {accepted:true,duplicate:true};
    u.ended=this.now();this.state='transcribing';return {accepted:true};
  }
  async audio({cohost_session,utterance_id,sequence,audioPath}={}){
    this.assertScope(cohost_session);
    const u=this.utterance;
    if(!u||u.id!==utterance_id||u.sequence!==sequence||u.ended===null||u.audioReceived){
      this.counts.stale++;return {accepted:false,stale:true};
    }
    if(this.now()-this.lastHeartbeat>this.leaseMs||this.now()-u.ended>this.transcriptionMs)
      return {accepted:false,stale:true};
    u.audioReceived=true;
    try {
      await this.interruption;
      if(!this.current(u))return {accepted:false,stale:true};
      const timeout=AbortSignal.timeout(this.transcriptionMs);
      const signal=AbortSignal.any([u.abort.signal,this.life.signal,timeout]);
      const result=await untilAbort(()=>this.session.whisper.transcribe({audioPath,signal}),signal);
      signal.throwIfAborted();
      if(!this.current(u))return {accepted:false,stale:true};
      if(result?.final!==true||typeof result.text!=='string'||!result.text.trim()||result.text.length>1000)
        throw new Error('No bounded final speech');
      u.text=result.text.trim();
      this.hostContext.push({sequence:u.sequence,text:u.text,at:this.now()});
      this.hostContext=this.hostContext.filter(row=>this.now()-row.at<=30000).slice(-3);
      // Only the private transcription is awaited by the upload route. Its
      // scratch WAV can now be deleted; model/audio work continues independently.
      u.task=this.respond(u).catch(async()=>{
        if(this.current(u))await this.disable({reason:'response_failed'}).catch(()=>{});
      });
      return {accepted:true,transcribed:true};
    }catch{
      if(!this.current(u))return {accepted:false,stale:true};
      this.counts.transcription_failures++;this.errorCode='transcription_failed';
      u.abort.abort();this.utterance=null;this.state='listening';
      return {accepted:false,error_code:'transcription_failed'};
    }
  }
  async respond(u){
    const wait=Math.max(0,u.ended+this.quietMs-this.now());
    if(wait)await this.pause(wait,undefined,{signal:u.abort.signal});
    await this.interruption;
    if(!this.current(u))return;
    if(this.now()-this.lastHeartbeat>this.leaseMs)return this.disable({reason:'microphone_disconnected'});
    if(this.session.mode!=='live'||this.session.turn)throw new Error('Cohost floor is unavailable');
    const fragments=this.hostContext.filter(row=>row.sequence>this.completedSequence&&row.sequence<=u.sequence);
    let text=fragments.map(row=>row.text).join('\n');
    if(text.length>1000)text=u.text;
    this.state='thinking';this.setGate(true);
    const result=await this.session.submit({kind:'cohost',text,
      session_id:this.session.scope.session_id,mode_epoch:this.session.epoch});
    if(!this.current(u))return;
    u.turnId=result.turn_id;u.responseStarted=this.now();
    const task=this.session.turn?.task;
    if(!task)throw new Error('Cohost response was not admitted');
    await task;
    if(!this.current(u))return;
    if(this.session.mode!=='live')throw new Error('Cohost response stopped');
    this.completedSequence=u.sequence;this.counts.replies++;
    u.text=null;this.utterance=null;this.state='listening';
  }
  observe(event){
    const u=this.utterance;
    if(!u||!this.current(u)||event.turn_id!==u.turnId)return;
    if(event.type==='line.started'){u.spoken=true;this.state='speaking';}
  }
  async tick(){
    if(!this.enabled)return;
    const u=this.utterance;
    if(this.now()-this.lastHeartbeat>this.leaseMs)
      return this.disable({reason:'microphone_disconnected'}).catch(()=>{});
    if(this.session.mode==='muted')return this.disable({reason:'stage_stopped'}).catch(()=>{});
    if(u&&u.ended===null&&this.now()-u.started>this.maxSpeechMs)
      return this.disable({reason:'speech_timeout'}).catch(()=>{});
    // Missing uploads (including intentionally discarded overlong clips) do
    // not reserve the floor forever or synthesize an empty utterance.
    if(u&&u.ended!==null&&!u.audioReceived&&this.now()-u.ended>3000){
      u.abort.abort();this.utterance=null;this.state='listening';
    }
    if(u?.responseStarted!==undefined&&!u.spoken&&this.now()-u.responseStarted>this.replyStartMs){
      await this.silence();if(this.enabled&&!this.utterance)this.errorCode='response_expired';
    }
  }
  async close(){this.closed=true;clearInterval(this.timer);return this.disable({reason:'closed'});}
}
