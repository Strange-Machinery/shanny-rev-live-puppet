import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DonationLedger} from '../src/donations/ledger.mjs';
import {DurableDonationQueue} from '../src/donations/durable-queue.mjs';
import {LiveDonations} from '../src/donations/live-donations.mjs';

function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
async function until(fn){const end=Date.now()+1500;while(Date.now()<end){if(fn())return;await delay(5);}throw Error('Donation pause condition not reached');}
const payment=id=>({source:'youtube',donation_id:'youtube:superchat:'+id,text:'Payment '+id});
const chat=id=>({id,snippet:{type:'superChatEvent',publishedAt:'2026-10-14T09:00:00Z',
  superChatDetails:{amountMicros:'5000000',currency:'USD',userComment:'Payment '+id}}});
const ready={mode:'live',turn_busy:false,conversation_busy:false,presentation_visible:false,error:''};

function queueFixture(t,override){
  const directory=mkdtempSync(join(tmpdir(),'cohost-queue-pause-'));
  const ledger=new DonationLedger(join(directory,'ledger.local'));
  const calls=[];let arms=0;
  const host=async data=>{
    calls.push(data);
    const special=override?.(data);
    if(special!==undefined)return special;
    if(data.action==='arm')return {session_id:'donations',mode_epoch:++arms};
    if(data.action==='status')return ready;
    if(data.action==='donate')return {status:'accepted'};
    if(data.action==='stop')return {stopped:true};
    if(data.action==='silence')return {waiting_for_tts:true,session_id:'donations',mode_epoch:++arms};
  };
  const queue=new DurableDonationQueue({directory,ledger,host,pollMs:5,timeoutMs:2000});
  t.after(async()=>{await queue.close();ledger.close();rmSync(directory,{recursive:true,force:true});});
  return {queue,ledger,calls};
}

test('queue pause preserves accepted pending payments and requires explicit donation re-enable',async t=>{
  const waiting=deferred();let waited=false;
  const f=queueFixture(t,data=>{if(data.action==='status'&&!waited){waited=true;return waiting.promise;}});
  await f.queue.enable();
  f.queue.ingest(payment('one'));f.queue.ingest(payment('two'));
  await until(()=>waited);
  const oldRevision=f.queue.revision;
  f.queue.pause();
  assert.equal(f.queue.enabled,false);assert.equal(f.queue.scope,null);
  assert.ok(f.queue.revision>oldRevision);
  assert.equal(f.queue.status().pending,2);
  assert.equal(f.queue.ingest(payment('during-cohost')).status,'disabled');
  assert.equal(f.ledger.has(payment('during-cohost').donation_id),true);
  waiting.resolve(ready);await f.queue.task;
  assert.equal(f.calls.some(x=>x.action==='stop'||x.action==='silence'||x.action==='donate'),false);
  assert.deepEqual(JSON.parse(readFileSync(f.queue.path,'utf8')).items.map(x=>x.state),['queued','queued']);
  await delay(20);assert.equal(f.queue.enabled,false);
  await f.queue.enable();
  await until(()=>f.queue.status().pending===0&&f.queue.status().inflight===0);
  assert.deepEqual(f.calls.filter(x=>x.action==='donate').map(x=>x.text),['Payment one','Payment two']);
  assert.equal(f.queue.ingest(payment('during-cohost')).status,'duplicate');
});

test('obsolete readiness errors cannot stop a new cohost or a newer explicitly enabled donation session',async t=>{
  for(const enableAgain of [false,true]){
    const waiting=deferred();let first=true;
    const f=queueFixture(t,data=>{if(data.action==='status'&&first){first=false;return waiting.promise;}});
    await f.queue.enable();f.queue.ingest(payment(String(enableAgain)));
    await until(()=>!first);const oldTask=f.queue.task;
    f.queue.pause();
    if(enableAgain)await f.queue.enable();
    waiting.reject(new Error('Old donation status request failed'));
    await oldTask;
    assert.equal(f.calls.some(x=>x.action==='stop'),false);
    assert.equal(f.queue.lastError,'','obsolete failures do not replace current diagnostics');
    if(enableAgain){
      await until(()=>f.calls.filter(x=>x.action==='donate').length===1);
      assert.equal(f.queue.enabled,true);
    }else{
      assert.equal(f.queue.status().pending,1);
      assert.equal(f.calls.some(x=>x.action==='donate'),false);
    }
  }
});

test('a late arm invalidated by pause cannot re-enable the queue or issue stale host STOP',async t=>{
  const arming=deferred();
  const f=queueFixture(t,data=>data.action==='arm'?arming.promise:undefined);
  const starting=f.queue.enable();
  assert.equal(f.queue.enabling,true);
  f.queue.pause();
  arming.resolve({session_id:'old',mode_epoch:1});
  await assert.rejects(starting,/cancelled/);
  assert.equal(f.queue.enabled,false);assert.equal(f.queue.scope,null);
  assert.equal(f.queue.enabling,false);
  assert.equal(f.calls.some(x=>x.action==='stop'),false);
});

test('late silence failure after queue pause cannot stop the new floor owner',async t=>{
  const silencing=deferred();
  const f=queueFixture(t,data=>data.action==='silence'?silencing.promise:undefined);
  await f.queue.enable();
  const pending=f.queue.interruptCurrent();
  f.queue.pause();
  silencing.reject(new Error('Obsolete interrupt failed'));
  await assert.rejects(pending,/Obsolete/);
  assert.equal(f.calls.some(x=>x.action==='stop'),false);
  assert.equal(f.queue.enabled,false);assert.equal(f.queue.scope,null);
});

function managerFixture(t,{start,stop,status,donate,silence,arm}={}){
  const directory=mkdtempSync(join(tmpdir(),'cohost-donation-mode-'));
  const calls=[];let source;
  const manager=new LiveDonations({directory,config:{youtube:{liveChatId:'fixture',accessToken:'private-fixture'}},
    host:async data=>{
      calls.push(data);
      if(data.action==='arm')return arm?arm():{session_id:'fixture',mode_epoch:1};
      if(data.action==='status')return status?status():ready;
      if(data.action==='donate')return donate?donate():{status:'accepted'};
      if(data.action==='silence')return silence?silence():{session_id:'fixture',mode_epoch:2,waiting_for_tts:true};
      if(data.action==='stop')return {stopped:true};
    },factories:{youtube:args=>(source={started:false,starts:0,stops:0,
      async start(){this.starts++;if(start)await start();this.started=true;args.onStatus('connected');},
      async stop(){this.stops++;if(stop)await stop();this.started=false;args.onStatus('disconnected');},
      emit(id){return args.onEvent(chat(id));}})}});
  manager.queue.pollMs=5;
  t.after(async()=>{await manager.close();rmSync(directory,{recursive:true,force:true});});
  return {manager,calls,get source(){return source;}};
}

test('cohost handoff revokes admission synchronously before provider disconnect and keeps stage untouched',async t=>{
  const disconnect=deferred(),waiting=deferred();let first=true,holdStop=true;
  const f=managerFixture(t,{stop:()=>holdStop?disconnect.promise:undefined,
    status:()=>{if(first){first=false;return waiting.promise;}return ready;}});
  await f.manager.enable();
  f.source.emit('accepted');await until(()=>!first);
  const paused=f.manager.pauseForCohost();
  assert.equal(f.manager.queue.enabled,false);
  assert.equal(f.manager.queue.scope,null);
  assert.equal(f.manager.status().pending,1);
  assert.equal(f.source.started,true,'disconnect is intentionally still pending');
  assert.deepEqual(f.source.emit('late').map(x=>x.status),['disabled']);
  await assert.rejects(f.manager.enable(),/still changing/);
  assert.throws(()=>f.manager.assertCanPauseForCohost(),/transition/);
  assert.equal(f.calls.some(x=>['stop','silence','donate'].includes(x.action)),false);
  waiting.resolve(ready);disconnect.resolve();holdStop=false;
  await paused;await f.manager.queue.task;
  assert.equal(f.source.started,false);assert.equal(f.manager.status().pending,1);
  assert.equal(f.calls.some(x=>['stop','silence','donate'].includes(x.action)),false);
  await delay(20);assert.equal(f.manager.status().enabled,false);
  await f.manager.enable();
  await until(()=>f.calls.some(x=>x.action==='donate'));
  assert.deepEqual(f.calls.filter(x=>x.action==='donate').map(x=>x.text),['Payment accepted']);
  assert.deepEqual(f.source.emit('late').map(x=>x.status),['duplicate']);
});

test('cohost preflight denies pending provider startup; STOP prevents its late completion from reconnecting intake',async t=>{
  const startup=deferred();let hold=true;
  const f=managerFixture(t,{start:()=>hold?startup.promise:undefined});
  const starting=f.manager.enable();
  await until(()=>f.source?.starts===1);
  const before=f.manager.queue.revision;
  assert.throws(()=>f.manager.assertCanPauseForCohost(),/transition/);
  await assert.rejects(f.manager.pauseForCohost(),/transition/);
  assert.equal(f.manager.queue.revision,before,'denied preflight performs no mode mutation');
  await f.manager.stop();
  startup.resolve();hold=false;
  await assert.rejects(starting,/cancelled/);
  assert.equal(f.source.started,false);
  assert.ok(f.source.stops>=2,'late startup must disconnect again after the earlier STOP');
  assert.equal(f.manager.queue.enabled,false);
  assert.equal(f.calls.filter(x=>x.action==='arm').length,1);
  assert.equal(f.calls.filter(x=>x.action==='stop').length,1);
});

test('cohost preflight denies pending silence and uncertain started paid dispatch',async t=>{
  const silencing=deferred(),dispatch=deferred();let holdDispatch=false;
  const f=managerFixture(t,{silence:()=>silencing.promise,
    donate:()=>holdDispatch?dispatch.promise:{status:'accepted'}});
  await f.manager.enable();
  const interrupt=f.manager.silence();
  assert.throws(()=>f.manager.assertCanPauseForCohost(),/transition/);
  silencing.resolve({session_id:'fixture',mode_epoch:2,waiting_for_tts:true});await interrupt;
  holdDispatch=true;f.source.emit('uncertain');
  await until(()=>f.calls.some(x=>x.action==='donate'));
  assert.equal(f.manager.queue.status().inflight,1);
  assert.throws(()=>f.manager.assertCanPauseForCohost(),/paid performance/);
  await assert.rejects(f.manager.pauseForCohost(),/paid performance/);
  dispatch.resolve({status:'accepted'});
  await until(()=>f.manager.queue.status().inflight===0);
  await f.manager.pauseForCohost();
  assert.equal(f.manager.queue.enabled,false);
  assert.equal(f.calls.some(x=>x.action==='stop'),false);
});
