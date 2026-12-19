import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    bindRtpRtcpPair,
    buildRtcpSenderReport,
    closeUdpSocket,
    learnRtpDestination,
    packRtp,
    parseRtcpType,
    parseRtpHeader,
    PcmuRtpPacer,
    PCMU_FRAME_BYTES,
    PCMU_FRAME_SAMPLES,
    PCMU_PAYLOAD_TYPE,
    RTP_HEADER_BYTES,
    RTCP_SR,
    RtpPacketizer,
    unixMsToNtp,
} from '../../src/sip/rtp-packetizer';

const SILENCE = 0xff;

function payload(packet: Buffer): Buffer {
    return packet.subarray(RTP_HEADER_BYTES);
}

test('packRtp / parseRtpHeader round-trip V=2, PT=0, marker, seq, ts, SSRC', () => {
    const packet = packRtp({
        marker: true,
        payloadType: PCMU_PAYLOAD_TYPE,
        sequence: 0xabc1,
        timestamp: 0x01020304,
        ssrc: 0x11223344,
        payload: Buffer.alloc(PCMU_FRAME_BYTES, 0x12),
    });
    assert.equal(packet.length, RTP_HEADER_BYTES + PCMU_FRAME_BYTES);
    const header = parseRtpHeader(packet);
    assert.deepEqual(header, {
        version: 2,
        marker: true,
        payloadType: 0,
        sequence: 0xabc1,
        timestamp: 0x01020304,
        ssrc: 0x11223344,
    });
    assert.equal(
        payload(packet).every((b) => b === 0x12),
        true,
    );
    assert.equal(parseRtpHeader(Buffer.alloc(8)), undefined);
});

test('packetizer keeps one SSRC and continuous sequence/timestamp across frames', () => {
    const packetizer = new RtpPacketizer({ ssrc: 7, sequence: 10, timestamp: 1000 });
    const first = packetizer.packetize(Buffer.alloc(PCMU_FRAME_BYTES, 0x11));
    const second = packetizer.packetize(Buffer.alloc(PCMU_FRAME_BYTES, 0x22));
    const third = packetizer.packetize(Buffer.alloc(PCMU_FRAME_BYTES, 0x33));
    assert.equal(first.header.ssrc, 7);
    assert.equal(second.header.ssrc, 7);
    assert.equal(third.header.ssrc, 7);
    assert.equal(first.header.sequence, 10);
    assert.equal(second.header.sequence, 11);
    assert.equal(third.header.sequence, 12);
    assert.equal(first.header.timestamp, 1000);
    assert.equal(second.header.timestamp, 1000 + PCMU_FRAME_SAMPLES);
    assert.equal(third.header.timestamp, 1000 + 2 * PCMU_FRAME_SAMPLES);
    assert.equal(first.header.marker, true);
    assert.equal(second.header.marker, false);
    assert.equal(packetizer.sequenceNumber, 13);
});

test('pacer fills silence, sets the marker on the first talkspurt, and keeps seq/ts/SSRC after a re-attach', () => {
    const packets: Buffer[] = [];
    const packetizer = new RtpPacketizer({ ssrc: 42, sequence: 1, timestamp: 8000 });
    const pacer = new PcmuRtpPacer(packetizer, (packet) => packets.push(packet));

    pacer.tick();
    pacer.tick();
    assert.equal(packets.length, 2);
    assert.equal(
        payload(packets[0]!).every((b) => b === SILENCE),
        true,
    );
    assert.equal(
        payload(packets[1]!).every((b) => b === SILENCE),
        true,
    );
    assert.equal(parseRtpHeader(packets[0]!)!.marker, false);
    assert.equal(parseRtpHeader(packets[0]!)!.ssrc, 42);
    assert.equal(parseRtpHeader(packets[1]!)!.sequence, 2);
    assert.equal(parseRtpHeader(packets[1]!)!.timestamp, 8000 + PCMU_FRAME_SAMPLES);

    pacer.push(Buffer.alloc(PCMU_FRAME_BYTES, 0x21));
    pacer.tick();
    const talk = parseRtpHeader(packets[2]!);
    assert.equal(talk?.marker, true);
    assert.equal(talk?.ssrc, 42);
    assert.equal(talk?.sequence, 3);
    assert.equal(talk?.timestamp, 8000 + 2 * PCMU_FRAME_SAMPLES);
    assert.equal(
        payload(packets[2]!).every((b) => b === 0x21),
        true,
    );

    pacer.push(Buffer.alloc(PCMU_FRAME_BYTES, 0x22));
    pacer.tick();
    assert.equal(parseRtpHeader(packets[3]!)!.marker, false);

    // Detach (no input) then re-attach: sequence/timestamp/SSRC continue.
    pacer.tick();
    assert.equal(
        payload(packets[4]!).every((b) => b === SILENCE),
        true,
    );
    pacer.push(Buffer.concat([Buffer.alloc(PCMU_FRAME_BYTES, 0x31), Buffer.alloc(PCMU_FRAME_BYTES, 0x32)]));
    pacer.tick();
    pacer.tick();
    const again = parseRtpHeader(packets[5]!);
    assert.equal(again?.ssrc, 42);
    assert.equal(again?.marker, true);
    assert.equal(again?.sequence, 6);
    assert.equal(again?.timestamp, 8000 + 5 * PCMU_FRAME_SAMPLES);
    assert.equal(
        payload(packets[5]!).every((b) => b === 0x31),
        true,
    );
    assert.equal(parseRtpHeader(packets[6]!)!.sequence, 7);
    assert.equal(
        payload(packets[6]!).every((b) => b === 0x32),
        true,
    );
});

test('learnRtpDestination updates the port on the allowed host and rejects others', () => {
    const current = { host: '192.168.1.20', port: 9654 };
    assert.deepEqual(learnRtpDestination(current, { address: '192.168.1.20', port: 40000 }, '192.168.1.20'), {
        host: '192.168.1.20',
        port: 40000,
    });
    assert.equal(learnRtpDestination(current, { address: '192.168.1.20', port: 9654 }, '192.168.1.20'), undefined);
    assert.equal(learnRtpDestination(current, { address: '192.168.1.54', port: 40000 }, '192.168.1.20'), undefined);
    assert.equal(learnRtpDestination(current, { address: '192.168.1.20', port: 80 }, '192.168.1.20'), undefined);
    assert.equal(learnRtpDestination(current, { address: 'not-an-ip', port: 40000 }, '192.168.1.20'), undefined);
});

test('buildRtcpSenderReport is a V=2 SR with optional reception report', () => {
    const ntp = unixMsToNtp(1_700_000_000_250);
    const sr = buildRtcpSenderReport({
        ssrc: 0x11111111,
        ntpMs: 1_700_000_000_250,
        rtpTimestamp: 16000,
        packetsSent: 12,
        octetsSent: 1920,
        report: { ssrc: 0x22222222, highestSeq: 99, fractionLost: 0, packetsLost: 0 },
    });
    assert.equal(parseRtcpType(sr), RTCP_SR);
    assert.equal(sr[0] >> 6, 2);
    assert.equal(sr[0] & 0x1f, 1);
    assert.equal(sr.readUInt32BE(4), 0x11111111);
    assert.equal(sr.readUInt32BE(8), ntp.msw);
    assert.equal(sr.readUInt32BE(12), ntp.lsw);
    assert.equal(sr.readUInt32BE(16), 16000);
    assert.equal(sr.readUInt32BE(20), 12);
    assert.equal(sr.readUInt32BE(24), 1920);
    assert.equal(sr.readUInt32BE(28), 0x22222222);
    assert.equal(sr.readUInt32BE(36), 99);
    const bare = buildRtcpSenderReport({
        ssrc: 1,
        ntpMs: 0,
        rtpTimestamp: 0,
        packetsSent: 0,
        octetsSent: 0,
    });
    assert.equal(bare[0] & 0x1f, 0);
    assert.equal(bare.length, 28);
});

test('bindRtpRtcpPair yields an even RTP port and RTCP on port+1', async () => {
    const pair = await bindRtpRtcpPair('127.0.0.1');
    try {
        assert.equal(pair.rtp.port % 2, 0);
        assert.equal(pair.rtcp.port, pair.rtp.port + 1);
    } finally {
        await closeUdpSocket(pair.rtp.socket);
        await closeUdpSocket(pair.rtcp.socket);
    }
});

test('pacer advances RTP timestamp after a stall instead of catching up one frame', () => {
    const sent: number[] = [];
    let now = 1_000_000;
    const packetizer = new RtpPacketizer({ ssrc: 1, sequence: 1, timestamp: 1000 });
    const pacer = new PcmuRtpPacer(
        packetizer,
        (_packet, header) => sent.push(header.timestamp),
        () => now,
    );
    pacer.start();
    assert.deepEqual(sent, [1000]);
    // 1020 ms later: 51 frames of 20 ms are due; more than MAX_STALL_FRAMES (10)
    // are skipped, one packet is sent, and its timestamp covers the whole stall.
    now += 1020;
    pacer.tick();
    assert.equal(sent.length, 2);
    assert.equal(sent[1], 1000 + 50 * PCMU_FRAME_SAMPLES);
    assert.equal(packetizer.sequenceNumber, 3);
    pacer.stop();
});

test('packetizer uses a configured payload type', () => {
    const packetizer = new RtpPacketizer({ payloadType: 101, sequence: 1, timestamp: 0, ssrc: 1 });
    const packed = packetizer.packetize(Buffer.alloc(PCMU_FRAME_BYTES, SILENCE), { silence: true });
    assert.equal(packed.header.payloadType, 101);
    assert.equal(parseRtpHeader(packed.packet)?.payloadType, 101);
});
