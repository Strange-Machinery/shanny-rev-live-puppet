/** Energy VAD is local to Buff's browser. It never recognises or stores text. */
export class CohostVad {
  constructor({sampleRate,threshold=0.012,onsetMs=80,silenceMs=600,preRollMs=200,maxSeconds=15,
    onEvent=()=>{},onAudio=()=>{},onOverflow=()=>{},makeId=()=>globalThis.crypto.randomUUID()}={}) {
    if(!Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>96000)
      throw new Error('Unsupported microphone sample rate');
    if(![threshold,onsetMs,silenceMs,preRollMs,maxSeconds].every(Number.isFinite)||threshold<=0||threshold>1||onsetMs<20||silenceMs<200||
        preRollMs<onsetMs||preRollMs>500||maxSeconds<1||maxSeconds>15)
      throw new Error('Invalid microphone segmentation settings');
    Object.assign(this,{sampleRate,threshold,onEvent,onAudio,onOverflow,makeId});
    this.onsetFrames=Math.ceil(sampleRate*onsetMs/1000);
    this.silenceFrames=Math.ceil(sampleRate*silenceMs/1000);
    this.preRollFrames=Math.ceil(sampleRate*preRollMs/1000);
    this.maxFrames=Math.floor(sampleRate*maxSeconds);
    this.sequence=0;this.reset();
  }
  reset(){this.pre=[];this.preFrames=0;this.voicedFrames=0;this.quietFrames=0;
    this.utterance=null;this.chunks=[];this.frames=0;this.overflow=false;}
  identity(){return this.utterance?{utterance_id:this.utterance.id,sequence:this.utterance.sequence}:null;}
  remember(chunk){
    this.pre.push(chunk);this.preFrames+=chunk.length;
    while(this.preFrames>this.preRollFrames&&this.pre.length){
      const excess=this.preFrames-this.preRollFrames;
      if(this.pre[0].length<=excess)this.preFrames-=this.pre.shift().length;
      else{this.pre[0]=this.pre[0].slice(excess);this.preFrames-=excess;}
    }
  }
  append(chunk){
    if(this.overflow)return;
    if(this.frames+chunk.length>this.maxFrames){
      this.overflow=true;this.chunks=[];this.frames=0;
      this.onOverflow(this.identity());return;
    }
    this.chunks.push(chunk);this.frames+=chunk.length;
  }
  push(samples){
    if(!(samples instanceof Float32Array)||!samples.length)return;
    // Bound each processing unit even if a test or browser changes worklet size.
    const block=Math.max(1,Math.round(this.sampleRate/100));
    for(let offset=0;offset<samples.length;offset+=block)this.pushBlock(samples.subarray(offset,offset+block));
  }
  pushBlock(samples){
    const chunk=new Float32Array(samples.length);let energy=0;
    for(let i=0;i<samples.length;i++){
      const value=Number.isFinite(samples[i])?Math.max(-1,Math.min(1,samples[i])):0;
      chunk[i]=value;energy+=value*value;
    }
    const voiced=Math.sqrt(energy/chunk.length)>=this.threshold;
    if(!this.utterance){
      this.remember(chunk);
      this.voicedFrames=voiced?this.voicedFrames+chunk.length:0;
      if(this.voicedFrames<this.onsetFrames)return;
      this.utterance={id:this.makeId(),sequence:++this.sequence};
      this.chunks=this.pre;this.frames=this.preFrames;this.pre=[];this.preFrames=0;
      this.quietFrames=0;this.overflow=false;
      this.onEvent({event:'speech-start',...this.identity()});
      return;
    }
    this.append(chunk);
    this.quietFrames=voiced?0:this.quietFrames+chunk.length;
    if(this.quietFrames<this.silenceFrames)return;
    const identity=this.identity(),chunks=this.chunks,frames=this.frames,overflow=this.overflow;
    this.reset();
    this.onEvent({event:'speech-end',...identity});
    if(!overflow&&frames)this.onAudio({...identity,chunks,frames,sampleRate:this.sampleRate});
    else if(overflow)this.onOverflow({...identity,completed:true});
  }
}

export function encodePcmWav({chunks,frames,sampleRate}){
  if(!Array.isArray(chunks)||!Number.isSafeInteger(frames)||frames<=0||
      !Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>96000||frames>sampleRate*15||
      chunks.some(chunk=>!(chunk instanceof Float32Array))||
      chunks.reduce((n,chunk)=>n+chunk.length,0)!==frames)throw new Error('Invalid microphone audio');
  const buffer=new ArrayBuffer(44+frames*2),view=new DataView(buffer);
  const ascii=(offset,text)=>[...text].forEach((c,i)=>view.setUint8(offset+i,c.charCodeAt(0)));
  ascii(0,'RIFF');view.setUint32(4,buffer.byteLength-8,true);ascii(8,'WAVE');ascii(12,'fmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);
  view.setUint32(24,sampleRate,true);view.setUint32(28,sampleRate*2,true);
  view.setUint16(32,2,true);view.setUint16(34,16,true);ascii(36,'data');view.setUint32(40,frames*2,true);
  let position=44;
  for(const chunk of chunks)for(const sample of chunk){
    const value=Number.isFinite(sample)?Math.max(-1,Math.min(1,sample)):0;
    view.setInt16(position,value<0?Math.round(value*32768):Math.round(value*32767),true);position+=2;
  }
  return new Uint8Array(buffer);
}

export function wavBase64(audio){
  const bytes=encodePcmWav(audio);let binary='';
  for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(binary);
}

/** Owns exactly one mic stream and tears it down synchronously on interruption. */
export class CohostMicrophone {
  constructor({onEvent=()=>{},onAudio=()=>{},onOverflow=()=>{},onLost=()=>{},
    mediaDevices=globalThis.navigator?.mediaDevices,AudioContextCtor=globalThis.AudioContext,
    AudioWorkletNodeCtor=globalThis.AudioWorkletNode,now=Date.now,timers=globalThis,vadOptions={}}={}){
    Object.assign(this,{onEvent,onAudio,onOverflow,onLost,mediaDevices,AudioContextCtor,
      AudioWorkletNodeCtor,now,timers,vadOptions});
    this.revision=0;this.running=false;this.listening=false;this.listeners=[];
  }
  async start({deviceId=''}={}){
    this.stop();const revision=++this.revision;
    if(!this.mediaDevices?.getUserMedia||!this.AudioContextCtor||!this.AudioWorkletNodeCtor)
      throw new Error('Microphone capture is unavailable');
    let input;
    try{
      input=await this.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,
        noiseSuppression:true,autoGainControl:true,...(deviceId?{deviceId:{exact:deviceId}}:{})},video:false});
      if(revision!==this.revision){input.getTracks().forEach(track=>track.stop());return false;}
      this.stream=input;this.context=new this.AudioContextCtor({sampleRate:48000});
      const context=this.context;
      await context.audioWorklet.addModule('/mic-worklet.js');
      if(revision!==this.revision)return false;
      await context.resume();
      if(revision!==this.revision)return false;
      this.vad=new CohostVad({...this.vadOptions,sampleRate:context.sampleRate,
        onEvent:this.onEvent,onAudio:this.onAudio,onOverflow:this.onOverflow});
      this.source=context.createMediaStreamSource(input);
      this.node=new this.AudioWorkletNodeCtor(context,'microphone-collector');
      this.gain=context.createGain();this.gain.gain.value=0;
      this.node.port.onmessage=event=>{
        if(!this.running||revision!==this.revision)return;
        this.lastFrame=this.now();if(this.listening)this.vad.push(event.data);
      };
      this.source.connect(this.node);this.node.connect(this.gain);this.gain.connect(context.destination);
      const lost=()=>{if(revision===this.revision&&this.running){this.stop();this.onLost();}};
      for(const track of input.getAudioTracks())for(const type of ['ended','mute']){
        track.addEventListener(type,lost);this.listeners.push(()=>track.removeEventListener(type,lost));
      }
      const stateChange=()=>{if(context.state!=='running')lost();};
      context.addEventListener?.('statechange',stateChange);
      this.listeners.push(()=>context.removeEventListener?.('statechange',stateChange));
      this.running=true;this.lastFrame=this.now();
      this.watchdog=this.timers.setInterval(()=>{if(this.now()-this.lastFrame>3000)lost();},1000);
      return true;
    }catch(error){
      if(revision===this.revision)this.stop();
      else if(input&&input!==this.stream)input.getTracks().forEach(track=>track.stop());
      throw error;
    }
  }
  activate(){if(!this.running)throw new Error('Microphone is not ready');this.vad.reset();this.listening=true;}
  async devices(){
    const devices=await this.mediaDevices.enumerateDevices?.()||[];
    return devices.filter(device=>device.kind==='audioinput'&&!/stereo mix|what u hear|loopback|obs/i.test(device.label));
  }
  interrupt(){this.vad?.reset();}
  stop(){
    this.revision++;this.running=false;this.listening=false;
    this.timers.clearInterval(this.watchdog);this.watchdog=null;
    for(const remove of this.listeners.splice(0))remove();
    if(this.node)this.node.port.onmessage=null;
    for(const node of [this.source,this.node,this.gain])try{node?.disconnect();}catch{}
    this.source=null;this.node=null;this.gain=null;
    const stream=this.stream,context=this.context;this.stream=null;this.context=null;
    stream?.getTracks().forEach(track=>track.stop());
    if(context)try{void Promise.resolve(context.close()).catch(()=>{});}catch{}
    this.vad?.reset();this.vad=null;
  }
}
