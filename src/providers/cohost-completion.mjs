import {readJson} from '../http-json.mjs';

const errors={
  cancelled:'Cohost writing cancelled.',
  timeout:'Cohost writer exceeded its response budget.',
  unavailable:'Cohost writer is unavailable.',
  malformed:'Cohost writer returned an invalid response.',
  busy:'Cohost writer is already handling a turn.',
  input:'Cohost writer input exceeds its budget.'
};
function failure(code){
  const error=new Error(errors[code]||errors.unavailable);
  error.name=code==='cancelled'?'AbortError':'CohostWriterError';
  error.code=code;
  return error;
}
function endpoint(baseUrl){
  let url;
  try{url=new URL(baseUrl);}catch{throw new Error('Configure the local Skyfall baseUrl and model.');}
  if(!['http:','https:'].includes(url.protocol)||
      !['127.0.0.1','localhost','[::1]'].includes(url.hostname)||
      url.username||url.password||url.search||url.hash||
      !['/','/v1','/v1/','/v1/chat/completions'].includes(url.pathname))
    throw new Error('Skyfall cohost requires an explicit loopback chat-completions endpoint.');
  url.pathname='/v1/chat/completions';
  return url.href;
}
function content(value){
  const choice=value?.choices?.[0],message=choice?.message;
  if(!Array.isArray(value?.choices)||value.choices.length!==1||choice?.finish_reason!=='stop'||
      typeof message?.content!=='string'||message.content.length>6000||
      (message.tool_calls!=null&&(!Array.isArray(message.tool_calls)||message.tool_calls.length))||
      message.function_call||message.reasoning_content||
      message.refusal||/<\/?think>/i.test(message.content))throw failure('malformed');
  try{JSON.parse(message.content);}catch{throw failure('malformed');}
  return message.content;
}

// Settle even when a transport/mock ignores AbortSignal. Its late result is
// observed but discarded; it can never become a second accepted response.
async function bounded(work,{signal,budgetMs}){
  if(signal?.aborted)throw failure('cancelled');
  const controller=new AbortController();
  let rejectAbort;
  const aborted=new Promise((_,reject)=>{rejectAbort=reject;});
  const cancel=()=>{controller.abort();rejectAbort(failure('cancelled'));};
  signal?.addEventListener('abort',cancel,{once:true});
  const timer=setTimeout(()=>{controller.abort();rejectAbort(failure('timeout'));},budgetMs);
  try{
    const result=await Promise.race([Promise.resolve().then(()=>work(controller.signal)),aborted]);
    if(signal?.aborted)throw failure('cancelled');
    if(controller.signal.aborted)throw failure('timeout');
    return result;
  }finally{
    clearTimeout(timer);signal?.removeEventListener('abort',cancel);
    controller.abort();
  }
}

/** A warm, producer-provisioned local Skyfall server. Never downloads a model. */
export function createCohostCompletion({skyfall,fallback,allowFallback=false,fetchImpl=fetch}={}){
  const {baseUrl,model,timeoutMs=10000,maxTokens=256}=skyfall||{};
  const url=endpoint(baseUrl);
  if(typeof model!=='string'||!model.trim()||model.length>200||/[\u0000-\u001f]/.test(model)||
      !Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>20000||
      !Number.isInteger(maxTokens)||maxTokens<64||maxTokens>512||
      typeof allowFallback!=='boolean'||typeof fetchImpl!=='function'||
      (allowFallback&&typeof fallback!=='function'))
    throw new Error('Invalid Skyfall model, response budget, or explicit fallback configuration.');
  let busy=false,lastRoute='none',lastError='none',fallbackCount=0,completed=0;
  const complete=async({messages,signal,responseSchema}={})=>{
    if(signal?.aborted)throw failure('cancelled');
    if(busy)throw failure('busy');
    let serialized;
    try{serialized=JSON.stringify({messages,responseSchema});}catch{throw failure('input');}
    if(!Array.isArray(messages)||!messages.length||messages.length>12||
        messages.some(m=>!m||!['system','user','assistant'].includes(m.role)||typeof m.content!=='string')||
        Buffer.byteLength(serialized)>26000)throw failure('input');
    busy=true;lastRoute='none';lastError='none';
    const deadline=Date.now()+timeoutMs;
    // The fallback shares the same end-to-end deadline; it cannot double it.
    const primaryBudget=allowFallback?Math.max(1,Math.floor(timeoutMs*0.7)):timeoutMs;
    try{
      try{
        const raw=await bounded(async requestSignal=>{
          let reply;
          try{
            reply=await fetchImpl(url,{method:'POST',redirect:'error',signal:requestSignal,
              headers:{'Content-Type':'application/json'},
              body:JSON.stringify({model:model.trim(),messages,stream:false,
                max_tokens:maxTokens,temperature:0.8,top_p:0.9,
                response_format:{type:'json_object',...(responseSchema?{schema:responseSchema}:{})},
                chat_template_kwargs:{enable_thinking:false}})});
          }catch{throw failure('unavailable');}
          if(!reply.ok){void reply.body?.cancel().catch(()=>{});throw failure('unavailable');}
          let value;
          try{value=await readJson(reply,24000);}catch{throw failure('malformed');}
          return content(value);
        },{signal,budgetMs:primaryBudget});
        lastRoute='skyfall';completed++;return raw;
      }catch(error){
        if(signal?.aborted||error.code==='cancelled')throw failure('cancelled');
        lastError=Object.hasOwn(errors,error.code)?error.code:'unavailable';
        if(!allowFallback)throw failure(lastError);
      }
      if(signal?.aborted)throw failure('cancelled');
      const remaining=deadline-Date.now();
      if(remaining<=0)throw failure('timeout');
      fallbackCount++;
      let raw;
      try{
        raw=await bounded(fallbackSignal=>fallback({messages,signal:fallbackSignal,responseSchema}),
          {signal,budgetMs:remaining});
      }catch(error){
        if(signal?.aborted||error.code==='cancelled')throw failure('cancelled');
        throw failure(error.code==='timeout'?'timeout':'unavailable');
      }
      if(typeof raw!=='string'||raw.length>6000||/<\/?think>/i.test(raw))throw failure('malformed');
      try{JSON.parse(raw);}catch{throw failure('malformed');}
      lastRoute='qwen-fallback';completed++;return raw;
    }catch(error){
      const code=signal?.aborted?'cancelled':Object.hasOwn(errors,error.code)?error.code:'unavailable';
      lastError=code;throw failure(code);
    }finally{busy=false;}
  };
  complete.status=()=>({primary:'skyfall',fallback_enabled:allowFallback,last_route:lastRoute,
    last_error:lastError,fallback_count:fallbackCount,completed,busy});
  return complete;
}
