/** Narrow remote testing UI; the model/runtime and private files stay on the producer. */
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual,createHmac} from 'node:crypto';
import {readFile,mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectWav} from './wav.mjs';
import {readJson} from './http-json.mjs';
import {createHttpStageRoutes} from './http-stage-routes.mjs';
import {createHttpStageProxy} from './http-stage-proxy.mjs';

// Even the private control page only needs a bounded state projection. Keep
// recognizer text, source paths, provider payloads and arbitrary errors local.
function cohostView(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const result={};
  for(const key of ['available','configured','enabled','muted','human_speaking',
    'accepted','stale','duplicate','silenced','waiting_for_tts','transcribed'])
    if(typeof value[key]==='boolean')result[key]=value[key];
  if(typeof value.cohost_session==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(value.cohost_session))
    result.cohost_session=value.cohost_session;
  else if(value.cohost_session===null)result.cohost_session=null;
  if(['off','starting','listening','hearing','transcribing','thinking','speaking','suspended'].includes(value.state))
    result.state=value.state;
  const errors=['start_failed','interruption_failed','microphone_disconnected','transcription_failed',
    'response_failed','stage_stopped','stage_disconnected','speech_timeout','response_expired'];
  if(value.error_code===null||errors.includes(value.error_code))result.error_code=value.error_code;
  for(const [group,keys] of Object.entries({
    counts:['utterances','replies','interruptions','stale','transcription_failures'],
    config:['quiet_ms','heartbeat_ms','lease_ms','max_audio_ms','reply_start_ms']})){
    if(value[group]&&typeof value[group]==='object'){
      result[group]={};for(const key of keys){const n=value[group][key];
        if(Number.isSafeInteger(n)&&n>=0&&n<=1e9)result[group][key]=n;}
    }
  }
  const p=value.provider;
  if(p&&typeof p==='object'){
    result.provider={};
    if(p.primary==='skyfall')result.provider.primary='skyfall';
    if(typeof p.fallback_enabled==='boolean')result.provider.fallback_enabled=p.fallback_enabled;
    if(['none','skyfall','qwen-fallback'].includes(p.last_route))result.provider.last_route=p.last_route;
    if(['none','cancelled','timeout','unavailable','malformed','busy','input'].includes(p.last_error))result.provider.last_error=p.last_error;
    for(const key of ['fallback_count','completed','max_lines','max_words_per_line'])
      if(Number.isSafeInteger(p[key])&&p[key]>=0&&p[key]<=1e9)result.provider[key]=p[key];
  }
  return result;
}

export async function serveRemotePanel({action, publicOrigin, scratch, token=randomBytes(32).toString('hex'), port=0,allowLocalPreview=false,viewerKey,httpStage,httpStageProxy}) {
  const origin=new URL(publicOrigin);
  if((origin.protocol!=='https:'&&!(allowLocalPreview&&origin.protocol==='http:'&&origin.hostname==='127.0.0.1'))||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash||token.length<32)
    throw new Error('A private HTTPS origin and strong access key are required');
  const assets=new Map();
  if(viewerKey!==undefined&&(typeof viewerKey!=='string'||!/^[a-f0-9]{64}$/.test(viewerKey)))throw new Error('Invalid private view-only OBS key');
  const viewToken=viewerKey||createHmac('sha256',token).update('buff-obs-view-v1').digest('hex');
  const httpRoutes=httpStage?createHttpStageRoutes({media:httpStage}):null;
  for(const [route,file,type] of [['/','index.html','text/html'],['/stage','stage.html','text/html'],['/stage-player.js','stage-player.js','text/javascript'],['/stage-page.js','stage-page.js','text/javascript'],['/panel.js','panel.js','text/javascript'],['/mic-worklet.js','mic-worklet.js','text/javascript'],['/panel.css','panel.css','text/css'],['/stage.css','stage.css','text/css']])
    assets.set(route,{body:await readFile(new URL('./remote-web/'+file,import.meta.url)),type});
  for(const file of ['popup-view.js','http-stage-player.js','http-stage-protocol.js','local-media-publisher.js','cohost-mic.js','cohost-panel.js'])
    assets.set('/'+file,{body:await readFile(new URL('./remote-web/'+file,import.meta.url)),type:'text/javascript'});
  assets.set('/watch',assets.get('/stage'));
  // Source-painted transparent 12-cel assets are producer-installed, not
  // external URLs. Missing artwork leaves the existing simple HUD operational.
  // Only these exact four fixed names can ever be served publicly.
  for(const file of ['popup-art.webp','popup-hotmic.webp','popup-art-still.webp','popup-hotmic-still.webp']){
    try{
      assets.set('/'+file,{body:await readFile(new URL('./remote-web/'+file,import.meta.url)),
        type:'image/webp'});
    }catch(error){if(error.code!=='ENOENT')throw error;}
  }
  // The music is producer-provided, locally served over the same private
  // OBS origin and never fetched from YouTube or third-party servers.
  try{
    assets.set('/rain-intro.mp3',{
      body:await readFile(new URL('./remote-web/rain-intro.mp3',import.meta.url)),
      type:'audio/mpeg'
    });
  }catch(error){if(error.code!=='ENOENT')throw error;}
  assets.set('/message-scroll.js',{body:await readFile(new URL('./remote-web/message-scroll.js',import.meta.url)),
    type:'text/javascript'});
  await mkdir(scratch,{recursive:true});
  let closed=false,busy=false,revision=0,lease=0,lastInterruption='stop',cohostUploads=0;
  const halt=async()=>{revision++;lastInterruption='stop';lease=0;await action({action:'stop'});};
  const timer=setInterval(()=>{
    if(!lease||Date.now()<=lease)return;
    lease=0;
    void (async()=>{
      // OBS Browser source must continue reacting while Buff's launcher is
      // closed. Live opt-in cannot be silently disabled by panel lease expiry.
      const state=await action({action:'donation-status'}).catch(()=>({}));
      if(!state?.enabled)await halt();
    })().catch(()=>{});
  },1000);
  timer.unref();
  const server=createServer((req,res)=>{
    const requestRevision=revision;
    res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
    void(async()=>{
      if(closed)return send(503,{error:'Producer sharing is closed.'});
      if(req.method==='GET'&&assets.has(req.url)) {const asset=assets.get(req.url);res.writeHead(200,{'Content-Type':asset.type});res.end(asset.body);return;}
      const supplied=Buffer.from(String(req.headers.authorization||''));
      const matches=value=>{const expected=Buffer.from('Bearer '+value);return supplied.length===expected.length&&timingSafeEqual(supplied,expected);};
      const operator=matches(token),viewer=matches(viewToken);
      if(!operator&&!viewer)return send(401,{error:'Reopen the private launcher supplied by your producer.'});
      const localOrigin='http://127.0.0.1:'+server.address().port;
      // A tunnel also connects from loopback. Its forwarded requests must
      // never acquire the local producer's publishing capability.
      const localProducer=allowLocalPreview&&operator&&req.headers.host===new URL(localOrigin).host&&
        ['127.0.0.1','::ffff:127.0.0.1','::1'].includes(req.socket.remoteAddress)&&
        !Object.keys(req.headers).some(h=>h==='forwarded'||h==='x-real-ip'||h.startsWith('x-forwarded-')||h.startsWith('cf-'));
      if(req.headers.origin&&req.headers.origin!==origin.origin&&!(allowLocalPreview&&req.headers.origin===localOrigin))return send(403,{error:'Origin rejected.'});
      if(req.method==='GET'&&req.url==='/api/http-stage/config'){
        const status=httpStage?.info()||(httpStageProxy?await action({action:'media-http-status'}).catch(()=>({enabled:false})):{enabled:false});
        return send(200,{enabled:status.enabled===true,can_publish:localProducer&&status.enabled===true,
          transport:'http-fmp4',default_enabled:false});
      }
      if(req.url.startsWith('/api/http-stage/')){
        if(httpRoutes)return await httpRoutes(req,res,{role:allowLocalPreview?'all':'receiver',
          operator,viewer,localOrigin});
        if(httpStageProxy)return await httpStageProxy(req,res);
        return send(503,{error:'HTTP stage transport is not enabled.'});
      }
      if(req.method==='POST'&&req.url==='/api/media'){
        let size=0;const parts=[];
        for await(const chunk of req){size+=chunk.length;if(size>64000)throw new Error('Stage message too large');parts.push(chunk);}
        const input=JSON.parse(Buffer.concat(parts).toString('utf8'));
        if(!['media-status','media-open','media-offer','media-poll','media-close','media-presented','media-rain-started','media-rain-ended','media-rain-failed'].includes(input?.action)||Object.keys(input).some(k=>!['action','id','sdp','nonce','ingest'].includes(k)))return send(400,{error:'Unsupported stage request'});
        if(input.ingest!==undefined&&(input.ingest!==true||input.action!=='media-open'||!localProducer||
            req.headers.origin!==localOrigin||!httpStage?.info().enabled))return send(403,{error:'Use the local producer to publish the stage.'});
        const {ingest,...request}=input;
        return send(200,await action({...request,viewer_role:ingest?'ingest':viewer?'obs':'preview'}));
      }
      if(!operator)return send(403,{error:'This OBS link is view-only.'});
      if(req.method==='GET'&&req.url==='/api/http-stage-link')
        return send(200,{url:(allowLocalPreview?localOrigin:origin.origin)+'/stage#transport=http&key='+viewToken,
          watch_url:(allowLocalPreview?localOrigin:origin.origin)+'/watch#transport=http&key='+viewToken});
      if(req.method==='GET'&&req.url==='/api/http-stage-source-link'){
        if(!localProducer||!httpStage?.info().enabled)return send(403,{error:'Use the local producer to publish the stage.'});
        return send(200,{url:localOrigin+'/stage#source=http&key='+token});
      }
      if(req.method==='GET'&&req.url==='/api/obs-link'){
        const enabled=httpStage?.info().enabled===true||
          (httpStageProxy?(await action({action:'media-http-status'}).catch(()=>({}))).enabled===true:false);
        return send(200,{url:(allowLocalPreview?localOrigin:origin.origin)+'/stage#'+(enabled?'transport=http&':'')+'key='+viewToken});
      }
      if(req.method==='GET'&&req.url==='/api/animations')return send(200,await action({action:'animations'}));
      if(req.method==='GET'&&req.url==='/api/status') {
        const s=await action({action:'status'});
        if(lease)lease=Date.now()+15000;
        return send(200,{mode:s.mode,whisper:s.whisper_available,qwen:s.qwen,speech:s.speech,
          busy:s.turn_busy||s.conversation_busy||s.active_audio>0,kind:'REMOTE_TESTING',production_ready:false,
            real_characters:Boolean(s.real_characters),history:s.history||[],error:s.error||'',latency:s.latency||null,
              microdirector:s.microdirector||null,media:s.media||null,donations:s.donations||null,
              cohost:cohostView(s.cohost)});
      }
      if(req.method!=='POST'||req.url!=='/api/action')return send(404,{error:'Unavailable.'});
      if(!String(req.headers['content-type']).startsWith('application/json'))return send(415,{error:'JSON required.'});
      let size=0;const chunks=[];
      for await(const chunk of req){size+=chunk.length;if(size>4_000_000)throw new Error('Request exceeds limit');chunks.push(chunk);}
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(input&&typeof input.action==='string'&&input.action.startsWith('cohost-')){
        const fields={
          'cohost-enable':['action'],
          'cohost-disable':['action','cohost_session'],
          'cohost-event':['action','cohost_session','event','utterance_id','sequence'],
          'cohost-audio':['action','cohost_session','utterance_id','sequence','audio']
        }[input.action];
        const validId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(value);
        if(Array.isArray(input)||!fields||Object.keys(input).some(k=>!fields.includes(k)))
          return send(400,{error:'Unsupported cohost input.'});
        if(input.action!=='cohost-enable'&&!(input.action==='cohost-disable'&&input.cohost_session===undefined)&&!validId(input.cohost_session))
          return send(400,{error:'A current cohost session is required.'});
        if(input.action==='cohost-enable'){
          const captured=++revision;lease=0;lastInterruption='cohost';
          const result=await action({action:'cohost-enable'});
          if(closed||captured!==revision){
            if(result?.cohost_session)await action({action:'cohost-disable',cohost_session:result.cohost_session});
            return send(409,{error:'Cohost start cancelled.'});
          }
          return send(200,cohostView(result));
        }
        if(input.action==='cohost-disable'){
          revision++;lease=0;lastInterruption='stop';
          return send(200,cohostView(await action(input)));
        }
        if(input.action==='cohost-event'){
          if(!['heartbeat','microphone-lost','speech-start','speech-end'].includes(input.event))
            return send(400,{error:'Unsupported cohost event.'});
          if(['heartbeat','microphone-lost'].includes(input.event)&&
            (input.sequence!==undefined||input.utterance_id!==undefined))
            return send(400,{error:'Unsupported cohost event fields.'});
          if(['speech-start','speech-end'].includes(input.event)&&
            (!validId(input.utterance_id)||!Number.isSafeInteger(input.sequence)||input.sequence<1))
            return send(400,{error:'Invalid cohost utterance.'});
          return send(200,cohostView(await action(input)));
        }
        if(!validId(input.utterance_id)||!Number.isSafeInteger(input.sequence)||input.sequence<1||
          typeof input.audio!=='string'||!input.audio.length||!/^[A-Za-z0-9+/]+={0,2}$/.test(input.audio))
          return send(400,{error:'Invalid cohost audio.'});
        if(cohostUploads>=2)return send(409,{error:'A cohost transcription is still finishing.'});
        const bytes=Buffer.from(input.audio,'base64');
        if(bytes.length>2_900_000||inspectWav(bytes,{allowedSampleRates:[16000,22050,24000,32000,44100,48000,96000]}).duration_ms>15000)
          return send(400,{error:'Cohost audio exceeds 15 seconds.'});
        cohostUploads++;let folder;
        try{
          folder=await mkdtemp(join(scratch,'cohost-'));
          const audioPath=join(folder,'utterance.wav');await writeFile(audioPath,bytes,{mode:0o600});
          const result=await action({action:'cohost-audio',cohost_session:input.cohost_session,
            utterance_id:input.utterance_id,sequence:input.sequence,audioPath});
          // Never serialize a recognizer/provider result or private transcript.
          return send(200,{accepted:result?.accepted===true,stale:result?.stale===true,
            transcribed:result?.transcribed===true,
            ...(result?.error_code==='transcription_failed'?{error_code:'transcription_failed'}:{})});
        }finally{if(folder)await rm(folder,{recursive:true,force:true});cohostUploads--;}
      }
      if(!input||Array.isArray(input)||Object.keys(input).some(k=>!['action','text','audio','id','target','context','catalogRevision','make_it_rain'].includes(k))||input.make_it_rain!==undefined&&typeof input.make_it_rain!=='boolean')return send(400,{error:'Unsupported input.'});
      if(input.action==='stop'){await halt();return send(200,{stopped:true});}
      if(input.action==='donation-stop'){
        revision++;lastInterruption='stop';lease=0;
        return send(200,await action({action:'donation-stop'}));
      }
      if(input.action==='silence'||input.action==='transcript'&&
          typeof input.text==='string'&&/^\s*shut\s+up[.!?]*\s*$/i.test(input.text)){
        // Only trusted operator transcript/control, never paid donor text.
        revision++;lastInterruption='silence';lease=Date.now()+15000;
        return send(200,await action({action:'silence'}));
      }
      if(input.action==='rain-now'){
        // Trusted operator only; no payment object or text is fabricated.
        if(busy)return send(409,{error:'A recording/test is running; finish it before money rain.'});
        return send(200,await action({action:'rain-now'}));
      }
      if(input.action==='donation-enable'){
        return send(200,await action({action:'donation-enable',make_it_rain:input.make_it_rain===true}));
      }
      if(input.action==='donation-mode'){
        return send(200,await action({action:'donation-mode',make_it_rain:input.make_it_rain===true}));
      }
      if(requestRevision!==revision)return send(409,{error:'Cancelled.'});
      if(input.action==='animate') {
        const result=await action({action:'animate',id:input.id,target:input.target,context:input.context,catalogRevision:input.catalogRevision});
        if(requestRevision!==revision)return send(409,{error:'Cancelled.'});
        lease=Date.now()+15000;
        return send(200,{...result,message:'Animation command accepted by the player.'});
      }
      if(!['donate','transcript','microphone'].includes(input.action))return send(400,{error:'Unsupported test.'});
      if(busy)return send(409,{error:'A test is running. Wait or press STOP.'});
      if(input.action!=='microphone'&&(typeof input.text!=='string'||!input.text.trim()||input.text.length>1000))return send(400,{error:'Enter 1–1000 characters.'});
      busy=true;const captured=revision;let folder;
      try {
        const current=()=>!closed&&captured===revision;
        let audioPath;
        if(input.action==='microphone') {
          if(typeof input.audio!=='string'||!input.audio.length||!/^[A-Za-z0-9+/]+={0,2}$/.test(input.audio))throw new Error('Invalid audio');
          const bytes=Buffer.from(input.audio,'base64');
          if(bytes.length>2_900_000||inspectWav(bytes).duration_ms>30000)throw new Error('Audio exceeds limit');
          folder=await mkdtemp(join(scratch,'remote-'));audioPath=join(folder,'utterance.wav');await writeFile(audioPath,bytes,{mode:0o600});
        }
        if(!current())return send(409,{error:'Cancelled.'});
        const scope=await action({action:'arm'});
        if(!current()){
          if(lastInterruption!=='silence')await halt();
          return send(409,{error:'Cancelled.'});
        }
        lease=Date.now()+15000;
        const result=await action({action:input.action==='donate'?'donate':'transcript',text:input.text,make_it_rain:input.make_it_rain===true,
          ...(audioPath?{audioPath,source:'OFFLINE_WAV'}:{}),actor:'SHANNY',session_id:scope.session_id,mode_epoch:scope.mode_epoch});
        if(!current())return send(409,{error:'Cancelled.'});
        send(200,{status:result.status,transcript:result.transcript,kind:result.kind,
          message:result.kind==='REAL_CHARACTERS'?'The characters are responding. Watch the stage preview.':input.action==='donate'?'Test donation accepted.':'Response test completed on the producer computer.'});
      } finally {if(folder)await rm(folder,{recursive:true,force:true});busy=false;}
    })().catch(()=>{if(!res.headersSent)send(409,{error:'Test could not finish. Press STOP and try again; the producer can check local diagnostics.'});else res.end();});
  });
  server.requestTimeout=20000;server.headersTimeout=10000;server.maxConnections=16;
  await new Promise((done,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',done);});
  return {port:server.address().port,token,origin:origin.origin,
    async close(){closed=true;clearInterval(timer);await halt().catch(()=>{});server.closeAllConnections();await new Promise(done=>server.close(done));}};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const config=JSON.parse(await readFile(resolve(process.argv[2]),'utf8'));
  const upstream=new URL(config.endpoint);
  if(upstream.protocol!=='http:'||upstream.hostname!=='127.0.0.1'||upstream.pathname!=='/action')throw new Error('Local producer backend required');
  const app=await serveRemotePanel({...config,
    httpStageProxy:createHttpStageProxy({endpoint:config.endpoint,token:config.upstreamToken}),action:async data=>{
    const reply=await fetch(upstream,{method:'POST',headers:{Authorization:'Bearer '+config.upstreamToken,'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(75000),redirect:'error'});
    const result=await readJson(reply,256000);if(!reply.ok)throw new Error('Producer action failed');return result;
  }});
  process.stdout.write(JSON.stringify({port:app.port})+'\n');
  let closing=false;const close=async()=>{if(closing)return;closing=true;await app.close();};
  process.stdin.resume();process.stdin.on('end',()=>void close());process.on('SIGTERM',()=>void close());
}
