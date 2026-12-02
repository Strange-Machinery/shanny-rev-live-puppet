import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { inspectWav } from './wav.mjs';
import {liveMood} from './live-moods.mjs';
import {verifyEpisodeCode} from './approved-delivery.mjs';

export const SCHEMA = 'shanny-rev-live-puppet/v1';

const MAX_BODY = 4096;
const MAX_CLIPS = 20;
const MAX_AUDIO_MEMORY = 32 * 1024 * 1024;
const CLIP_TTL_MS = 120_000;
const PREPARED_TTL_MS = 60_000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

async function parseBody(req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large');
    parts.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Object required');
    }
    return data;
  } catch {
    throw new HttpError(400, 'Invalid JSON object');
  }
}

function quantile(samples, q) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(q * sorted.length) - 1] * 100) / 100;
}

/**
 * Loopback-only stage gateway. No dialogue generator, ASR, or Unity capture.
 * Queued speech is serialized for one GPU worker. Audio is bounded in memory.
 */
export function createLiveServer({ provider, token, host = '127.0.0.1', port = 8770,
  maxPending = 4, now = Date.now, startMuted = false } = {}) {
  if (!provider || typeof provider.generate !== 'function') {
    throw new Error('A voice provider is required');
  }
  if (typeof token !== 'string' || token.length < 12) {
    throw new Error('Use a random API token with at least 12 characters');
  }
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error('MVP only supports loopback host');
  }

  let cursor = 0;
  let epoch = 0;
  const sessionId = randomUUID();
  let muted = startMuted;
  let running = false;
  let closed = false;
  let active = null;
  const queue = [];
  const events = [];
  const clips = new Map();
  const prepared = new Map();
  const latencySamples = [];
  const playback = [];
  let stage = null;
  const jobs = new Map();
  const counters = { accepted: 0, ready: 0, failed: 0, cancelled: 0, panic: 0 };

  function emit(type, fields = {}) {
    const event = { schema_version: SCHEMA, session_id: sessionId, epoch, seq: ++cursor, type,
      timestamp_unix_ms: Date.now(), ...fields };
    events.push(event);
    if (events.length > 256) events.shift();
    return event;
  }

  function cancelJob(job) {
    if (!job) return;
    job.cancelled = true;
    // Cooperative providers can stop their owned request. The existing
    // resident OmniVoice worker does not implement CANCEL, so retain the
    // serial worker slot until generate() actually settles in that case.
    job.abort.abort();
  }

  function invalidate(type) {
    epoch++;
    counters.cancelled += queue.length;
    for (const job of queue) { job.cancelCounted = true; cancelJob(job); }
    queue.length = 0;
    cancelJob(active);
    clips.clear();
    prepared.clear();
    jobs.clear();
    emit(type);
  }

  function purgeClips() {
    for (const [id, entry] of clips) {
      if (entry.expires <= now()) clips.delete(id);
    }
    for (const [id, entry] of prepared) {
      if (entry.expires <= now() || !clips.has(id)) {
        prepared.delete(id);
        if (entry.state === 'prepared') clips.delete(id);
      }
    }
  }

  function storeClip(id, wav) {
    purgeClips();
    if (wav.length > MAX_AUDIO_MEMORY) throw new Error('Audio memory limit exceeded');
    let currentBytes = () => [...clips.values()].reduce((sum, value) => sum + value.wav.length, 0);
    while (clips.size >= MAX_CLIPS || currentBytes() + wav.length > MAX_AUDIO_MEMORY) {
      const first = clips.keys().next().value;
      if (first === undefined) break;
      clips.delete(first);
      prepared.delete(first);
    }
    clips.set(id, { wav, expires: now() + CLIP_TTL_MS });
  }

  function pump() {
    if (running || closed) return;
    const job = queue.shift();
    if (!job) return;
    if (job.epoch !== epoch || job.cancelled) { counters.cancelled++; pump(); return; }
    running = true;
    active = job;
    void (async () => {
      try {
        const generated = await provider.generate({
          id: job.id, actor: job.actor, text: job.text, mood:job.mood, voiceCode:job.voice_code,
          prepareOnly: job.prepareOnly, signal: job.abort.signal
        });
        const wav = Buffer.from(generated.wav ?? generated);
        const meta = inspectWav(wav);
        if (job.epoch !== epoch || closed || job.cancelled) {
          if (!job.cancelCounted) counters.cancelled++;
          return;
        }
        storeClip(job.id, wav);
        const latency = performance.now() - job.submittedAt;
        latencySamples.push(latency);
        if (latencySamples.length > 200) latencySamples.shift();
        counters.ready++;
        if (job.prepareOnly) {
          prepared.set(job.id, {
            state: 'prepared', actor: job.actor, mood:job.mood, voice_code:job.voice_code||null, epoch: job.epoch,
            expires: now() + PREPARED_TTL_MS,
            duration_ms: meta.duration_ms
          });
        }
        job.delivered = !job.prepareOnly;
        emit(job.prepareOnly ? 'speech.prepared' : 'speech.ready', {
          id: job.id, actor: job.actor, mood:job.mood, voice_code:job.voice_code||null,
          provider_timings: generated.timings ?? null,
          delivery: job.delivery,
          audio_path: job.prepareOnly ? null : '/v1/audio/' + job.id,
          duration_ms: meta.duration_ms,
          request_to_ready_ms: Math.round(latency * 100) / 100 });
      } catch (error) {
        if (job.epoch !== epoch || closed || job.cancelled) {
          if (!job.cancelCounted) counters.cancelled++;
          return;
        }
        counters.failed++;
        emit('speech.failed', { id: job.id, actor: job.actor,
          reason: error instanceof Error ? error.message.slice(0, 240) : 'Unknown voice failure' });
      } finally {
        // Only the request that owns this slot may release it. A late
        // completion must never clear a newer request or change mute state.
        if (active === job) {
          active = null;
          running = false;
          pump();
        }
      }
    })();
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) { res.end(); return; }
      json(res, error instanceof HttpError ? error.status : 500, {
        schema_version: SCHEMA,
        error: error instanceof HttpError ? error.message : 'Internal error'
      });
    });
  });

  async function handle(req, res) {
    const expected = Buffer.from('Bearer ' + token);
    const supplied = Buffer.from(String(req.headers.authorization || ''));
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      json(res, 401, { error: 'Unauthorized' }); return;
    }
    const url = new URL(req.url || '/', 'http://localhost');
    purgeClips();
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      json(res, 200, { schema_version: SCHEMA, cursor,
        provider: provider.name || 'custom',
        pending: queue.length + Number(running), prepared: [...prepared.values()].filter(p => p.state === 'prepared').length,
        epoch, muted, session_id: sessionId,
        events_retained: events.length }); return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/events') {
      if (url.searchParams.has('session') && url.searchParams.get('session') !== sessionId) {
        json(res, 409, { error: 'session_changed' }); return;
      }
      const raw = url.searchParams.get('after') ?? '0';
      if (!/^(0|[1-9]\d{0,14})$/.test(raw)) throw new HttpError(400, 'Bad event cursor');
      const after = Number(raw);
      if (!Number.isSafeInteger(after) || after > cursor) {
        throw new HttpError(400, 'Bad event cursor');
      }
      if (events.length && after < events[0].seq - 1) {
        json(res, 409, { schema_version: SCHEMA, error: 'history_gap',
          latest_cursor: cursor }); return;
      }
      const page = events.filter(event => event.seq > after).slice(0, 32);
      json(res, 200, { schema_version: SCHEMA,
        session_id: sessionId, epoch, muted,
        cursor: page.length ? page[page.length - 1].seq : after,
        events: page }); return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/metrics') {
      json(res, 200, { schema_version: SCHEMA,
        ...counters, prepared_entries: prepared.size, clip_count: clips.size, job_count: jobs.size,
        pending: queue.length + Number(running),
        ready_p50_ms: quantile(latencySamples, 0.5),
        ready_p95_ms: quantile(latencySamples, 0.95),
        sample_count: latencySamples.length, playback, stage }); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/stage') {
      const body = await parseBody(req);
      if (body.session_id !== sessionId || body.epoch !== epoch) throw new HttpError(409, 'Stale stage heartbeat');
      if (typeof body.instance_id !== 'string' || body.instance_id.length > 80 ||
          !['shanny_playing', 'rev_playing', 'muted'].every(k => typeof body[k] === 'boolean') ||
          !['shanny_jaw', 'rev_jaw'].every(k => Number.isFinite(body[k]) && body[k] >= 0 && body[k] <= 100)) {
        throw new HttpError(400, 'Invalid stage heartbeat');
      }
      stage = { instance_id: body.instance_id, received_unix_ms: Date.now(),
        shanny_playing: body.shanny_playing, rev_playing: body.rev_playing,
        shanny_jaw: body.shanny_jaw, rev_jaw: body.rev_jaw, muted: body.muted };
      json(res, 200, { status: 'recorded' }); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/playback') {
      const body = await parseBody(req);
      const job = jobs.get(body.id);
      if (body.session_id !== sessionId || body.epoch !== epoch || !job || body.actor !== job.actor) {
        throw new HttpError(409, 'Stale or unknown playback');
      }
      if (!job.delivered || job.cancelled) throw new HttpError(409, 'Speech not delivered');
      if (!['started', 'finished', 'stopped'].includes(body.state)) throw new HttpError(400, 'Invalid playback state');
      const row = { id: body.id, actor: body.actor, state: body.state,
        request_to_ack_ms: performance.now() - job.submittedAt };
      for (const key of ['transport_decode_ms', 'queue_to_play_ms', 'peak_jaw_weight', 'idle_jaw_weight', 'max_audio_sample', 'average_fps', 'max_frame_ms']) {
        if (body[key] !== undefined) {
          if (!Number.isFinite(body[key]) || body[key] < 0) throw new HttpError(400, 'Invalid playback measurement');
          row[key] = body[key];
        }
      }
      if (job.playbackState === body.state) {
        json(res, 200, { status: 'duplicate' }); return;
      }
      if (body.state === 'started' && job.playbackState) {
        throw new HttpError(409, 'Playback already terminated');
      }
      if (body.state !== 'started' && job.playbackState !== 'started') {
        throw new HttpError(409, 'Playback finish/stop without started receipt');
      }
      job.playbackState = body.state;
      playback.push(row);
      if (playback.length > 200) playback.shift();
      emit('playback.' + body.state, { id: body.id, actor: job.actor });
      json(res, 200, { status: 'recorded' }); return;
    }
    if (req.method === 'GET' && /^\/v1\/audio\/[a-f0-9-]{36}$/.test(url.pathname)) {
      purgeClips();
      const id = url.pathname.substring('/v1/audio/'.length);
      if (prepared.get(id)?.state === 'prepared') throw new HttpError(409, 'Audio held until release');
      const clip = clips.get(id);
      if (!clip) throw new HttpError(404, 'Audio expired or unavailable');
      res.writeHead(200, { 'Content-Type': 'audio/wav',
        'Content-Length': clip.wav.length, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      res.end(clip.wav); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/speak') {
      const body = await parseBody(req);
      if ((body.session_id !== undefined || body.epoch !== undefined) &&
          (body.session_id !== sessionId || body.epoch !== epoch)) throw new HttpError(409, 'Stale speak session or epoch');
      if (muted) throw new HttpError(423, 'Stage muted; explicit resume required');
      if (!['SHANNY', 'REV'].includes(body.actor)) {
        throw new HttpError(400, 'actor must be SHANNY or REV');
      }
      let mood;try{mood=liveMood(body.actor,body.mood);}catch{throw new HttpError(400,'Invalid actor expression mood');}
      if(body.voice_code!==undefined&&!verifyEpisodeCode(body.actor,body.voice_code))
        throw new HttpError(400,'Unapproved episode voice delivery');
      if (typeof body.text !== 'string' || !body.text.trim() ||
          body.text.length > 1000) {
        throw new HttpError(400, 'text must be 1-1000 characters');
      }
      if (body.delivery !== undefined && !['queue', 'interrupt'].includes(body.delivery)) {
        throw new HttpError(400, 'delivery must be queue or interrupt');
      }
      if (body.prepare_only !== undefined && typeof body.prepare_only !== 'boolean') {
        throw new HttpError(400, 'prepare_only must be boolean');
      }
      if (body.prepare_only === true && body.delivery === 'interrupt') {
        throw new HttpError(400, 'Prepared speech cannot interrupt until released');
      }
      if (body.delivery !== 'interrupt' && queue.length + Number(running) >= maxPending) {
        throw new HttpError(429, 'Voice worker queue is full');
      }
      const id = randomUUID();
      if (body.delivery === 'interrupt') invalidate('interrupt');
      const job = { id, actor: body.actor, text: body.text.trim(), mood,
        ...(body.voice_code?{voice_code:body.voice_code}:{}),
        delivery: body.delivery || 'queue', prepareOnly: body.prepare_only === true,
        cancelled: false, abort: new AbortController(), epoch, submittedAt: performance.now() };
      queue.push(job);
      jobs.set(id, job);
      if (jobs.size > 256) jobs.delete(jobs.keys().next().value);
      counters.accepted++;
      json(res, 202, { schema_version: SCHEMA, request_id: id, status: 'queued' });
      pump(); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/release') {
      const body = await parseBody(req);
      if (typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) {
        throw new HttpError(400, 'Valid prepared speech ID required');
      }
      if (body.session_id !== sessionId || body.epoch !== epoch) {
        throw new HttpError(409, 'Stale release session or epoch');
      }
      if (muted) throw new HttpError(423, 'Stage muted');
      const entry = prepared.get(body.id);
      if (!entry || entry.epoch !== epoch) {
        throw new HttpError(409, 'Unknown or not-ready prepared audio');
      }
      if (entry.expires <= now() || !clips.has(body.id)) {
        prepared.delete(body.id);
        clips.delete(body.id);
        throw new HttpError(410, 'Prepared audio expired');
      }
      if (entry.state === 'released') {
        json(res, 200, { status: 'already_released' }); return;
      }
      if (body.after_read_id !== undefined) {
        const read = jobs.get(body.after_read_id);
        if (!read || read.epoch !== epoch || read.playbackState !== 'finished' ||
            [...jobs.values()].some(j => j.playbackState === 'started')) {
          throw new HttpError(409, 'Donation has not finished or stage still speaking');
        }
      }
      entry.state = 'released';
      jobs.get(body.id).delivered = true;
      emit('speech.ready', { id: body.id, actor: entry.actor, mood:entry.mood, voice_code:entry.voice_code||null,
        delivery: 'queue', audio_path: '/v1/audio/' + body.id,
        duration_ms: entry.duration_ms, prepared_release: true });
      json(res, 200, { status: 'released' }); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/discard') {
      const body = await parseBody(req);
      if (typeof body.id !== 'string' || !/^[a-f0-9-]{36}$/.test(body.id)) {
        throw new HttpError(400, 'Valid prepared speech ID required');
      }
      if (body.session_id !== sessionId || body.epoch !== epoch) {
        throw new HttpError(409, 'Stale discard session or epoch');
      }
      const job = jobs.get(body.id);
      if (!job || !job.prepareOnly || job.epoch !== epoch) {
        throw new HttpError(404, 'Unknown prepared speech job');
      }
      if (prepared.get(body.id)?.state === 'released') {
        throw new HttpError(409, 'Cannot discard already released speech');
      }
      if (job.cancelled) {
        json(res, 200, { status: 'already_discarded' }); return;
      }
      cancelJob(job);
      const index = queue.indexOf(job);
      if (index >= 0) {
        queue.splice(index, 1);
        counters.cancelled++;
        job.cancelCounted = true;
      }
      prepared.delete(body.id);
      clips.delete(body.id);
      emit('speech.discarded', { id: body.id, actor: job.actor });
      json(res, 200, { status: 'discarded' }); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/panic') {
      muted = true;
      counters.panic++;
      invalidate('panic');
      json(res, 200, { schema_version: SCHEMA, status: 'muted', epoch }); return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/resume') {
      if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) {
        const body = await parseBody(req);
        if ((body.session_id !== undefined || body.epoch !== undefined) &&
            (body.session_id !== sessionId || body.epoch !== epoch)) throw new HttpError(409, 'Stale resume session or epoch');
      }
      muted = false;
      emit('resume');
      json(res, 200, { status: 'ready', epoch }); return;
    }
    throw new HttpError(404, 'Unknown route');
  }

  return {
    async start() {
      if (closed) throw new Error('Server already closed');
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const address = server.address();
      return { host, port: address.port };
    },
    async close() {
      closed = true;
      epoch++;
      for (const job of queue) cancelJob(job);
      queue.length = 0;
      cancelJob(active);
      clips.clear();
      prepared.clear();
      jobs.clear();
      await new Promise(resolve => server.close(resolve));
      await provider.close?.();
    },
    get cursor() { return cursor; },
    get activeRequestId() { return active?.id || null; }
  };
}
