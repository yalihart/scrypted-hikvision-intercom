import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fail, ok, sdkError } from '../src/sdk/errors';
import {
    codecForEncoding,
    ffmpegTalkArguments,
    FramePacer,
    framesDue,
    framesToSkip,
    MAX_STALL_FRAMES,
    MAX_CATCH_UP_FRAMES,
    TalkSession,
    type AudioSource,
    type VoiceChannel,
} from '../src/talk';
import { recordingConsole } from './helpers/fakes';

test('frames are 160 bytes, padded with mu-law silence', () => {
    const pacer = new FramePacer();
    pacer.push(Buffer.alloc(200, 0x11));
    const first = pacer.nextFrame();
    assert.equal(first.frame.length, 160);
    assert.equal(first.padded, false);
    const second = pacer.nextFrame();
    assert.equal(second.padded, true);
    assert.equal(second.frame[39], 0x11);
    assert.equal(second.frame[40], 0xff);
});

test('the queue is capped at 400 ms and drops the oldest audio', () => {
    const pacer = new FramePacer();
    const dropped = pacer.push(Buffer.alloc(160 * 25));
    assert.equal(pacer.queuedBytes, 160 * 20);
    assert.equal(dropped, 160 * 5);
});

test('framesDue keeps a 20 ms cadence and limits catch-up bursts', () => {
    assert.equal(framesDue(0, 19, 0), 0);
    assert.equal(framesDue(0, 20, 0), 1);
    assert.equal(framesDue(0, 100, 3), 2);
    assert.equal(framesDue(0, 10_000, 0), MAX_CATCH_UP_FRAMES);
    assert.equal(framesDue(0, 100, 10), 0);
});

test('G.711 encodings map to ffmpeg codecs', () => {
    assert.equal(codecForEncoding(1), 'pcm_mulaw');
    assert.equal(codecForEncoding(2), 'pcm_alaw');
    assert.equal(codecForEncoding(0), undefined);
});

test('ffmpeg is asked for raw 8 kHz mono G.711 on stdout', () => {
    const args = ffmpegTalkArguments(['-i', 'input'], 'pcm_mulaw');
    assert.deepEqual(args.slice(-9), ['-acodec', 'pcm_mulaw', '-ar', '8000', '-ac', '1', '-f', 'mulaw', 'pipe:1']);
    assert.ok(args.includes('-vn'));
});

function fakeVoice(options: { start?: ReturnType<VoiceChannel['start']>; encoding?: number } = {}) {
    const log: string[] = [];
    let handle = 0;
    const voice: VoiceChannel = {
        getEncoding: async () => ok(options.encoding ?? 1),
        start: () => options.start ?? Promise.resolve(ok(handle++)),
        queue: (h, audio) => void log.push(`queue ${h} ${audio.length}`),
        stop: async (h) => {
            log.push(`stop ${h}`);
            return ok({ framesSent: 1, framesFailed: 0, silenceFrames: 0, droppedBytes: 0, lastErrorCode: 0 });
        },
    };
    return { voice, log };
}

function fakeSource() {
    let data: (chunk: Buffer) => void = () => {};
    let end: (reason: string) => void = () => {};
    const state = { stopped: false };
    const source: AudioSource = {
        onData: (l) => (data = l),
        onEnd: (l) => (end = l),
        stop: () => (state.stopped = true),
    };
    return { source, state, push: (b: Buffer) => data(b), end: (r: string) => end(r) };
}

test('talk opens the voice channel, forwards audio and closes it', async () => {
    const { voice, log } = fakeVoice();
    const talk = new TalkSession(voice, recordingConsole());
    const src = fakeSource();
    let codec = '';
    await talk.start(async (c) => {
        codec = c;
        return src.source;
    });
    assert.equal(codec, 'pcm_mulaw');
    src.push(Buffer.alloc(320));
    await talk.stop();
    assert.deepEqual(log, ['queue 0 320', 'stop 0']);
    assert.equal(src.state.stopped, true);
    assert.equal(talk.active, false);
});

test('back-to-back stop and start run in order (HomeKit does this)', async () => {
    const { voice, log } = fakeVoice();
    const talk = new TalkSession(voice, recordingConsole());
    await talk.start(async () => fakeSource().source);
    const stop = talk.stop();
    const start = talk.start(async () => fakeSource().source);
    await Promise.all([stop, start]);
    assert.deepEqual(log, ['stop 0']);
    assert.equal(talk.active, true);
    await talk.stop();
    assert.deepEqual(log, ['stop 0', 'stop 1']);
});

test('a busy talk channel fails start with the reason', async () => {
    const { voice } = fakeVoice({ start: Promise.resolve(fail(sdkError('NET_DVR_StartVoiceCom_MR_V30', 31))) });
    const talk = new TalkSession(voice, recordingConsole());
    await assert.rejects(
        talk.start(async () => fakeSource().source),
        /talk channel is busy/,
    );
    assert.equal(talk.active, false);
});

test('when ffmpeg ends on its own the voice channel is closed', async () => {
    const { voice, log } = fakeVoice();
    const talk = new TalkSession(voice, recordingConsole());
    const src = fakeSource();
    await talk.start(async () => src.source);
    src.end('ffmpeg exited');
    await talk.stop();
    assert.deepEqual(log, ['stop 0']);
});

test('a failing audio source closes the voice channel it opened', async () => {
    const { voice, log } = fakeVoice();
    const talk = new TalkSession(voice, recordingConsole());
    await assert.rejects(
        talk.start(async () => {
            throw new Error('no ffmpeg');
        }),
        /no ffmpeg/,
    );
    assert.deepEqual(log, ['stop 0']);
});

test('N6: after the worker is blocked for more than 200 ms the missed frames are skipped, not burst', () => {
    // 5 s blocked inside a synchronous SDK call: 250 frames behind.
    assert.equal(framesToSkip(0, 5_000, 0), 249);
    assert.equal(framesDue(0, 5_000, 249), 1);
    // Short stalls are caught up normally.
    assert.equal(framesToSkip(0, MAX_STALL_FRAMES * 20, 0), 0);
    assert.equal(framesToSkip(0, (MAX_STALL_FRAMES + 1) * 20, 0), MAX_STALL_FRAMES);
});
