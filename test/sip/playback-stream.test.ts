import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FFmpegInput, ResponseMediaStreamOptions } from '@scrypted/sdk';
import {
    prebufferRefreshDelayMs,
    sipPlaybackMediaOptions,
    videoStreamOptionsChanged,
} from '../../src/sip/playback-stream';

const stream: ResponseMediaStreamOptions = {
    id: '101',
    name: 'Main stream',
    container: 'rtsp',
    video: { codec: 'h264' },
    audio: { codec: 'pcm_mulaw' },
};

const sip = {
    inputArguments: ['-f', 'sdp', '-i', '/tmp/hik-sip-recv.sdp'],
    mediaStreamOptions: {
        id: 'sip-call',
        name: 'SIP call',
        container: 'sdp',
        video: { codec: 'h264' },
        audio: { codec: 'pcm_mulaw' },
        refreshAt: Date.now(),
    },
} as FFmpegInput;

test('sipPlaybackMediaOptions keeps the camera stream id and disables prebuffer', () => {
    const opts = sipPlaybackMediaOptions(stream, sip);
    assert.equal(opts.id, '101');
    assert.equal(opts.name, 'Main stream');
    assert.equal(opts.container, 'sdp');
    assert.equal(opts.prebuffer, 0);
    assert.equal(opts.audio?.codec, 'pcm_mulaw');
    assert.notEqual(opts.container, 'rtsp');
    assert.ok(!('refreshAt' in opts));
    assert.equal(opts.refreshAt, undefined);
});

test('sipPlaybackMediaOptions never sets refreshAt (Press #3 prebuffer tight-loop regression)', () => {
    const now = 1_700_000_030_000;
    // How @scrypted/prebuffer-mixin schedules a refresh (plugins/prebuffer-mixin/src/main.ts).
    assert.equal(prebufferRefreshDelayMs(now, now), -30_000);
    assert.ok(Number.isNaN(prebufferRefreshDelayMs(undefined, now)));
    const opts = sipPlaybackMediaOptions(stream, sip);
    // Even if the SIP FFmpeg input carried a refreshAt, it must not be forwarded.
    assert.ok(!('refreshAt' in opts));
    assert.ok(Number.isNaN(prebufferRefreshDelayMs(opts.refreshAt, now)));
});

test('videoStreamOptionsChanged does not emit on the first snapshot or when options are unchanged', () => {
    const opts = [{ id: '101', name: 'Camera', container: 'rtsp', video: { codec: 'h264' } }];
    assert.equal(videoStreamOptionsChanged(undefined, opts), false);
    assert.equal(videoStreamOptionsChanged(opts, opts), false);
    assert.equal(videoStreamOptionsChanged(opts, JSON.parse(JSON.stringify(opts))), false);
    assert.equal(videoStreamOptionsChanged(opts, [{ ...opts[0], id: '102' }]), true);
});
