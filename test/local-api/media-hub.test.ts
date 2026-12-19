import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSocket } from 'node:dgram';
import { buildHubFfmpegArgs, RtspMediaHub } from '../../src/local-api/media-hub';
import { ApiError } from '../../src/local-api/errors';

function fakeChild() {
    const child = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
        killed: boolean;
        kill: (sig?: string) => boolean;
    };
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
        child.killed = true;
        child.emit('exit', null, 'SIGKILL');
        return true;
    };
    return child;
}

test('buildHubFfmpegArgs uses zero-transcode -c:v copy and -c:a copy to loopback RTP ports', () => {
    const args = buildHubFfmpegArgs('rtsp://127.0.0.1:12345/abc', 50000, 50002);
    assert.ok(args.includes('-c:v'));
    assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
    assert.ok(args.includes('-c:a'));
    assert.equal(args[args.indexOf('-c:a') + 1], 'copy');
    assert.ok(args.some((a) => a.startsWith('rtp://127.0.0.1:50000')));
    assert.ok(args.includes('rtp://127.0.0.1:50002'));
});

test('RtspMediaHub shares one upstream pull across subscribers, fans out RTP, and stops when last leaves', async () => {
    let spawns = 0;
    let videoPort = 0;
    let audioPort = 0;
    let lastChild: ReturnType<typeof fakeChild> | undefined;

    const hub = new RtspMediaHub({
        resolveUrl: async () => ({ url: 'rtsp://127.0.0.1:38888/rebroadcast', source: 'rebroadcast' }),
        ffmpegPath: async () => '/usr/bin/ffmpeg',
        logger: { info: () => undefined, warn: () => undefined },
        startupCheckMs: 5,
        spawnFn: ((_cmd: string, args: string[]) => {
            spawns += 1;
            const vArg = args.find((a) => a.includes('pkt_size=1200')) ?? '';
            const aArg = args.at(-1) ?? '';
            videoPort = Number(/127\.0\.0\.1:(\d+)/.exec(vArg)?.[1] ?? 0);
            audioPort = Number(/127\.0\.0\.1:(\d+)/.exec(aArg)?.[1] ?? 0);
            lastChild = fakeChild();
            return lastChild as never;
        }) as never,
    });

    const v1: Buffer[] = [];
    const a1: Buffer[] = [];
    const v2: Buffer[] = [];
    const sub1 = await hub.subscribe('sub', { onVideoRtp: (p) => v1.push(p), onAudioRtp: (p) => a1.push(p) });
    const sub2 = await hub.subscribe('sub', { onVideoRtp: (p) => v2.push(p), onAudioRtp: () => undefined });

    assert.equal(spawns, 1);
    assert.equal(hub.activeSubscriberCount('sub'), 2);
    assert.ok(videoPort > 0 && audioPort > 0);

    const sender = createSocket('udp4');
    await new Promise<void>((resolve) =>
        sender.send(Buffer.from([0x80, 0x60, 0, 1]), videoPort, '127.0.0.1', () => resolve()),
    );
    await new Promise<void>((resolve) =>
        sender.send(Buffer.from([0x80, 0x00, 0, 2]), audioPort, '127.0.0.1', () => resolve()),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    sender.close();

    assert.equal(v1.length, 1);
    assert.equal(v2.length, 1);
    assert.equal(a1.length, 1);

    sub1.unsubscribe();
    assert.equal(hub.activeSubscriberCount('sub'), 1);
    assert.equal(lastChild?.killed, false);

    sub2.unsubscribe();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    assert.equal(hub.activeSubscriberCount('sub'), 0);
    assert.equal(lastChild?.killed, true);
});

test('RtspMediaHub returns 503 media_unavailable when stream URL is missing or ffmpeg exits immediately', async () => {
    const missing = new RtspMediaHub({
        resolveUrl: async () => undefined,
        ffmpegPath: async () => '/usr/bin/ffmpeg',
        logger: { info: () => undefined, warn: () => undefined },
        startupCheckMs: 5,
    });
    await assert.rejects(
        () => missing.subscribe('sub', { onVideoRtp: () => undefined, onAudioRtp: () => undefined }),
        (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === 'media_unavailable',
    );

    const failing = new RtspMediaHub({
        resolveUrl: async () => ({ url: 'rtsp://192.168.1.20:554/102', source: 'rtsp' }),
        ffmpegPath: async () => '/usr/bin/ffmpeg',
        logger: { info: () => undefined, warn: () => undefined },
        startupCheckMs: 20,
        spawnFn: (() => {
            const c = fakeChild();
            setTimeout(() => c.emit('exit', 1, null), 2);
            return c as never;
        }) as never,
    });
    await assert.rejects(
        () => failing.subscribe('sub', { onVideoRtp: () => undefined, onAudioRtp: () => undefined }),
        (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === 'media_unavailable',
    );
});
