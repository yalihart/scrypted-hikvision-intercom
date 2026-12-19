import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSocket } from 'node:dgram';
import { audioEncodeArguments, bindUdpPort, buildReceiveSdp, startRtpBridge } from '../../src/sip/rtp-bridge';
import { parseRtcpType, parseRtpHeader, RTCP_SR } from '../../src/sip/rtp-packetizer';
import { parseSdp } from '../../src/sip/sdp';

function pcmuOffer(audioPort: number, extraAudioAttrs: string[] = []): ReturnType<typeof parseSdp> {
    return parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 127.0.0.1',
            's=Talk session',
            'c=IN IP4 127.0.0.1',
            't=0 0',
            `m=audio ${audioPort} RTP/AVP 0`,
            'a=rtpmap:0 PCMU/8000',
            ...extraAudioAttrs,
            'a=sendrecv',
            'm=video 19856 RTP/AVP 96',
            'a=rtpmap:96 H264/90000',
            'a=sendrecv',
        ].join('\r\n'),
    );
}

async function listenUdp(
    port: number,
): Promise<{ socket: ReturnType<typeof createSocket>; close: () => Promise<void> }> {
    const socket = createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, '127.0.0.1', () => resolve());
    });
    return {
        socket,
        close: () => new Promise((resolve) => socket.close(() => resolve())),
    };
}

test('audioEncodeArguments write raw µ-law to stdout, not an RTP URL', () => {
    const args = audioEncodeArguments(['-i', 'pipe:0']);
    assert.ok(args.includes('pcm_mulaw'));
    assert.ok(args.includes('mulaw'));
    assert.equal(args.at(-1), 'pipe:1');
    assert.equal(
        args.some((a) => a.startsWith('rtp://')),
        false,
    );
    assert.equal(args.includes('-pkt_size'), false);
});

test('startRtpBridge advertises PCMU sendrecv, an even RTP port, and sends silence without ffmpeg', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const received: Buffer[] = [];
    dest.socket.on('message', (msg) => received.push(Buffer.from(msg)));
    const spawned: string[][] = [];
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: ((_cmd: string, args: string[]) => {
            spawned.push(args);
            return {
                stdout: { on: () => undefined },
                stderr: { on: () => undefined },
                exitCode: 0,
                signalCode: null,
                kill: () => undefined,
            };
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        assert.match(bridge.answerSdp, /m=audio \d+ RTP\/AVP 0/);
        assert.match(bridge.answerSdp, /a=rtpmap:0 PCMU\/8000/);
        assert.match(bridge.answerSdp, /a=ptime:20/);
        assert.match(bridge.answerSdp, /a=sendrecv/);
        assert.doesNotMatch(bridge.answerSdp, /OPUS/);
        assert.equal(bridge.audio.encoding, 'pcmu');
        assert.equal(bridge.audio.localPort % 2, 0);
        assert.equal(bridge.audio.rtcpPort, bridge.audio.localPort + 1);
        assert.ok(bridge.audio.ssrc);
        assert.ok(bridge.video?.localPort);
        assert.equal(spawned.length, 0);
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(received.length >= 2, `expected silence RTP, got ${received.length}`);
        const first = parseRtpHeader(received[0]!);
        const second = parseRtpHeader(received[1]!);
        assert.equal(first?.payloadType, 0);
        assert.equal(first?.ssrc, bridge.audio.ssrc);
        assert.equal(second?.ssrc, first?.ssrc);
        assert.equal(second?.sequence, (first!.sequence + 1) & 0xffff);
        assert.equal(second?.timestamp, (first!.timestamp + 160) >>> 0);
        assert.equal(received[0]!.length, 172);
        assert.equal(bridge.stats().outboundAudio >= 2, true);
    } finally {
        await bridge.stop();
        dest.socket.close();
    }
});

test('bindUdpPort yields a real port', async () => {
    const bound = await bindUdpPort('127.0.0.1');
    try {
        assert.ok(bound.port > 0);
    } finally {
        bound.socket.close();
    }
});

test('buildReceiveSdp describes loopback inbound audio and H.264', () => {
    const sdp = buildReceiveSdp({
        audio: { port: 40000, payload: 0, rtpmap: '0 PCMU/8000' },
        video: { port: 40002, payload: 96, fmtp: 'profile-level-id=4D001F' },
    });
    assert.match(sdp, /c=IN IP4 127\.0\.0\.1/);
    assert.match(sdp, /m=audio 40000 RTP\/AVP 0/);
    assert.match(sdp, /a=rtpmap:0 PCMU\/8000/);
    assert.match(sdp, /m=video 40002 RTP\/AVP 96/);
    assert.match(sdp, /a=fmtp:96 profile-level-id=4D001F/);
    assert.equal((sdp.match(/a=recvonly/g) ?? []).length, 2);
    assert.doesNotMatch(sdp, /o=Scrypted/);
});

test('createPlaybackInput forwards inbound RTP to the loopback SDP port', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        const playback = await bridge.createPlaybackInput();
        const again = await bridge.createPlaybackInput();
        const args = playback.inputArguments ?? [];
        const sdpPath = args[args.indexOf('-i') + 1];
        assert.ok(sdpPath && sdpPath.endsWith('.sdp'));
        assert.equal(again.inputArguments, playback.inputArguments);
        const sdp = (await import('node:fs')).readFileSync(sdpPath, 'utf8');
        const match = /m=audio (\d+)/.exec(sdp);
        assert.ok(match);
        const destPort = parseInt(match[1], 10);
        const received = await new Promise<Buffer>((resolve, reject) => {
            const receiver = createSocket('udp4');
            const timer = setTimeout(() => {
                receiver.close();
                reject(new Error('did not receive forwarded RTP'));
            }, 1000);
            receiver.on('error', (err) => {
                clearTimeout(timer);
                receiver.close();
                reject(err);
            });
            receiver.bind(destPort, '127.0.0.1', () => {
                const sender = createSocket('udp4');
                const packet = Buffer.concat([
                    Buffer.from([0x80, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
                    Buffer.from('rtp-test'),
                ]);
                sender.send(packet, bridge.audio.localPort, '127.0.0.1', (err) => {
                    sender.close();
                    if (err) {
                        clearTimeout(timer);
                        receiver.close();
                        reject(err);
                    }
                });
            });
            receiver.on('message', (msg) => {
                clearTimeout(timer);
                receiver.close();
                resolve(msg);
            });
        });
        assert.ok(received.length >= 12);
        assert.equal(received.subarray(12).toString(), 'rtp-test');
    } finally {
        await bridge.stop();
        dest.socket.close();
    }
});

test('replaceSendInput respawns only the encoder and keeps SSRC, ports, and sequence', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const headers: NonNullable<ReturnType<typeof parseRtpHeader>>[] = [];
    dest.socket.on('message', (msg) => {
        const header = parseRtpHeader(msg);
        if (header) headers.push(header);
    });
    const spawned: string[][] = [];
    const kills: number[] = [];
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: ((_cmd: string, args: string[]) => {
            spawned.push(args);
            return {
                stdout: { on: () => undefined },
                stderr: { on: () => undefined },
                exitCode: null,
                signalCode: null,
                kill: () => {
                    kills.push(spawned.length);
                },
            };
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        assert.equal(spawned.length, 0);
        await new Promise((r) => setTimeout(r, 45));
        const before = headers.length;
        assert.ok(before >= 1);
        const audioPort = bridge.audio.localPort;
        const ssrc = bridge.audio.ssrc;
        await bridge.replaceSendInput({ inputArguments: ['-i', 'pipe:3'] });
        assert.equal(kills.length, 0); // no encoder was running during silence
        assert.equal(spawned.length, 1);
        assert.ok(spawned[0]!.includes('pipe:3'));
        assert.ok(spawned[0]!.includes('pcm_mulaw'));
        assert.equal(spawned[0]!.at(-1), 'pipe:1');
        assert.equal(
            spawned[0]!.some((a) => a.startsWith('rtp://')),
            false,
        );
        await bridge.replaceSendInput({ inputArguments: [] });
        assert.ok(kills.length >= 1);
        await new Promise((r) => setTimeout(r, 45));
        const after = headers.slice(before);
        assert.ok(after.length >= 1);
        assert.equal(bridge.audio.localPort, audioPort);
        assert.equal(bridge.audio.ssrc, ssrc);
        assert.ok(headers.every((h) => h.ssrc === ssrc));
        for (let i = 1; i < headers.length; i++) {
            assert.equal(headers[i]!.sequence, (headers[i - 1]!.sequence + 1) & 0xffff);
            assert.equal(headers[i]!.timestamp, (headers[i - 1]!.timestamp + 160) >>> 0);
        }
    } finally {
        await bridge.stop();
        dest.socket.close();
    }
});

test('sends RTP from the advertised SDP audio port (symmetric RTP)', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const got = new Promise<{ port: number; buf: Buffer }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no RTP arrived at the offer port')), 1000);
        dest.socket.on('message', (buf, rinfo) => {
            clearTimeout(timer);
            resolve({ port: rinfo.port, buf: Buffer.from(buf) });
        });
    });
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        const arrived = await got;
        assert.equal(arrived.port, bridge.audio.localPort);
        const header = parseRtpHeader(arrived.buf);
        assert.equal(header?.payloadType, 0);
        assert.equal(header?.ssrc, bridge.audio.ssrc);
        assert.ok(bridge.stats().outboundAudio >= 1);
    } finally {
        await bridge.stop();
        dest.socket.close();
    }
});

test('learns the panel RTP source port and sends later packets there', async () => {
    const offerPort = await bindUdpPort('127.0.0.1');
    const learned = await bindUdpPort('127.0.0.1');
    const firstOnOffer = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no RTP on the offer port')), 1000);
        offerPort.socket.once('message', () => {
            clearTimeout(timer);
            resolve();
        });
    });
    const laterOnLearned = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no RTP on the learned port')), 1000);
        learned.socket.on('message', (_buf, rinfo) => {
            clearTimeout(timer);
            resolve(rinfo.port);
        });
    });
    const bridge = await startRtpBridge(pcmuOffer(offerPort.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        await firstOnOffer;
        await packProbe(learned.socket, bridge.audio.localPort);
        const sourcePort = await laterOnLearned;
        assert.equal(sourcePort, bridge.audio.localPort);
        assert.equal(bridge.stats().learnedRemote, `127.0.0.1:${learned.port}`);
    } finally {
        await bridge.stop();
        offerPort.socket.close();
        learned.socket.close();
    }
});

function packProbe(from: ReturnType<typeof createSocket>, destPort: number): Promise<void> {
    const header = Buffer.from([0x80, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02]);
    return new Promise((resolve, reject) => {
        from.send(header, destPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
    });
}

test('sends an RTCP sender report on the RTP port + 1', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const rtcpPort = dest.port + 1;
    const rtcp = await listenUdp(rtcpPort);
    const got = new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no RTCP SR')), 1000);
        rtcp.socket.on('message', (msg) => {
            clearTimeout(timer);
            resolve(Buffer.from(msg));
        });
    });
    const offer = pcmuOffer(dest.port, [`a=rtcp:${rtcpPort}`]);
    const bridge = await startRtpBridge(offer, {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        rtcpIntervalMs: 200,
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        const packet = await got;
        assert.equal(parseRtcpType(packet), RTCP_SR);
        assert.ok(bridge.stats().outboundRtcp >= 1);
        assert.equal(bridge.audio.rtcpPort, bridge.audio.localPort + 1);
    } finally {
        await bridge.stop();
        dest.socket.close();
        await rtcp.close();
    }
});

test('stop() waits until the talkback ffmpeg process is dead', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const { spawn } = await import('node:child_process');
    const { pidIsAlive } = await import('../../src/sip/ffmpeg-process');
    const childArgs: string[] = ['-e', 'setInterval(() => {}, 1000)'];
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: process.execPath,
        input: { inputArguments: ['-i', 'pipe:0'] },
        allowedDestIp: '127.0.0.1',
        spawnFn: ((_cmd: string, _args: string[]) => {
            return spawn(process.execPath, childArgs, { stdio: 'ignore' });
        }) as unknown as typeof spawn,
    });
    try {
        const pids = bridge.pids();
        assert.equal(pids.length, 1);
        assert.equal(pidIsAlive(pids[0]!), true);
        await bridge.stop();
        assert.equal(bridge.pids().length, 0);
        assert.equal(pidIsAlive(pids[0]!), false);
    } finally {
        dest.socket.close();
    }
});

function fakeEncoder() {
    const child = new EventEmitter() as EventEmitter & {
        stdout: { on: () => undefined };
        stderr: { on: () => undefined };
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        pid: number;
        kill: (sig?: NodeJS.Signals) => boolean;
    };
    child.stdout = { on: () => undefined };
    child.stderr = { on: () => undefined };
    child.exitCode = null;
    child.signalCode = null;
    child.pid = 800000 + Math.floor(Math.random() * 10000);
    child.kill = (sig?: NodeJS.Signals) => {
        child.signalCode = sig ?? 'SIGTERM';
        setTimeout(() => child.emit('exit', null, child.signalCode), 5);
        return true;
    };
    return child;
}

test('does not learn an RTP destination from an RTCP packet on the audio port (L1)', async () => {
    const offerPort = await bindUdpPort('127.0.0.1');
    const other = await bindUdpPort('127.0.0.1');
    const firstOnOffer = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no RTP on the offer port')), 1000);
        offerPort.socket.once('message', () => {
            clearTimeout(timer);
            resolve();
        });
    });
    const bridge = await startRtpBridge(pcmuOffer(offerPort.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        await firstOnOffer;
        const rr = Buffer.alloc(12);
        rr[0] = 0x80;
        rr[1] = 201; // RTCP RR; 7-bit RTP PT is 73
        rr.writeUInt16BE(1, 2);
        rr.writeUInt32BE(0x1234, 4);
        await new Promise<void>((resolve, reject) => {
            other.socket.send(rr, bridge.audio.localPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(bridge.stats().learnedRemote, undefined);
        const laterOnOffer = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('RTP left the offer port after the RTCP packet')), 400);
            offerPort.socket.once('message', () => {
                clearTimeout(timer);
                resolve();
            });
        });
        await laterOnOffer;
        assert.equal(bridge.stats().learnedRemote, undefined);
    } finally {
        await bridge.stop();
        offerPort.socket.close();
        other.socket.close();
    }
});

test('a missing ffmpeg does not crash the plugin (M1)', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const warnings: string[] = [];
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: '/no/such/ffmpeg-m1-7419a8c',
        input: { inputArguments: ['-i', 'pipe:0'] },
        allowedDestIp: '127.0.0.1',
        logger: {
            warn: (m) => warnings.push(m),
            info: () => undefined,
            debug: () => undefined,
        },
    });
    try {
        await new Promise((r) => setTimeout(r, 80));
        assert.ok(
            warnings.some((w) => /ffmpeg/i.test(w)),
            `expected an ffmpeg warning, got ${JSON.stringify(warnings)}`,
        );
        assert.equal(bridge.pids().length, 0);
        assert.ok(bridge.stats().outboundAudio >= 1);
    } finally {
        await bridge.stop();
        dest.socket.close();
    }
});

test('concurrent replaceSendInput keeps a single live encoder (L2)', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const kids: ReturnType<typeof fakeEncoder>[] = [];
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: ['-i', 'a'] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            const child = fakeEncoder();
            kids.push(child);
            return child;
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        await Promise.all([
            bridge.replaceSendInput({ inputArguments: ['-i', 'b'] }),
            bridge.replaceSendInput({ inputArguments: ['-i', 'c'] }),
        ]);
        const live = kids.filter((k) => k.signalCode === null);
        assert.equal(live.length, 1);
        assert.equal(bridge.pids().length, 1);
        assert.equal(kids.length, 3);
    } finally {
        await bridge.stop();
        dest.socket.close();
    }
    assert.equal(kids.filter((k) => k.signalCode === null).length, 0);
});

test('replaceSendInput racing hang-up does not orphan ffmpeg (L3)', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const kids: ReturnType<typeof fakeEncoder>[] = [];
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: ['-i', 'a'] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            const child = fakeEncoder();
            kids.push(child);
            return child;
        }) as unknown as typeof import('node:child_process').spawn,
    });
    const replacing = bridge.replaceSendInput({ inputArguments: ['-i', 'b'] });
    await bridge.stop();
    await replacing;
    assert.equal(kids.filter((k) => k.signalCode === null).length, 0);
    assert.equal(bridge.pids().length, 0);
    dest.socket.close();
});

test('startRtpBridge ignores inbound RTP from a host other than the registrar', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const packet = Buffer.alloc(12 + 160, 0);
    packet[0] = 0x80;
    const bridge = await startRtpBridge(pcmuOffer(dest.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    const foreign = createSocket('udp4');
    const local = createSocket('udp4');
    try {
        await new Promise<void>((resolve, reject) => {
            foreign.once('error', reject);
            foreign.bind(0, '127.0.0.9', () => resolve());
        });
        await new Promise<void>((resolve, reject) => {
            local.once('error', reject);
            local.bind(0, '127.0.0.1', () => resolve());
        });
        await new Promise<void>((resolve, reject) => {
            foreign.send(packet, bridge.audio.localPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(bridge.stats().inboundAudio, 0);
        assert.equal(bridge.stats().lastInboundFrom, undefined);
        await new Promise<void>((resolve, reject) => {
            local.send(packet, bridge.audio.localPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(bridge.stats().inboundAudio, 1);
        assert.match(bridge.stats().lastInboundFrom ?? '', /^127\.0\.0\.1:/);
    } finally {
        foreign.close();
        local.close();
        await bridge.stop();
        dest.socket.close();
    }
});

test('learnSource: false leaves outbound RTP on the offered port', async () => {
    const offerPort = await bindUdpPort('127.0.0.1');
    const other = await bindUdpPort('127.0.0.1');
    const laterOnOffer = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no later RTP on the offer port')), 1000);
        let seen = 0;
        offerPort.socket.on('message', (_buf, rinfo) => {
            seen += 1;
            if (seen >= 2) {
                clearTimeout(timer);
                resolve(rinfo.port);
            }
        });
    });
    const unexpected: number[] = [];
    other.socket.on('message', () => unexpected.push(Date.now()));
    const bridge = await startRtpBridge(pcmuOffer(offerPort.port), {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        learnSource: false,
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        await packProbe(other.socket, bridge.audio.localPort);
        const sourcePort = await laterOnOffer;
        assert.equal(sourcePort, bridge.audio.localPort);
        assert.equal(bridge.stats().learnedRemote, undefined);
        assert.equal(unexpected.length, 0);
    } finally {
        await bridge.stop();
        offerPort.socket.close();
        other.socket.close();
    }
});

test('rtcpEnabled: false does not send RTCP sender reports', async () => {
    const dest = await bindUdpPort('127.0.0.1');
    const rtcpPort = dest.port + 1;
    const rtcp = await listenUdp(rtcpPort);
    let saw = 0;
    rtcp.socket.on('message', () => {
        saw += 1;
    });
    const offer = pcmuOffer(dest.port, [`a=rtcp:${rtcpPort}`]);
    const bridge = await startRtpBridge(offer, {
        localIp: '127.0.0.1',
        ffmpegPath: 'ffmpeg',
        input: { inputArguments: [] },
        allowedDestIp: '127.0.0.1',
        rtcpEnabled: false,
        rtcpIntervalMs: 20,
        spawnFn: (() => {
            throw new Error('ffmpeg should not start for silence');
        }) as unknown as typeof import('node:child_process').spawn,
    });
    try {
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(saw, 0);
        assert.equal(bridge.stats().outboundRtcp, 0);
    } finally {
        await bridge.stop();
        dest.socket.close();
        await rtcp.close();
    }
});
