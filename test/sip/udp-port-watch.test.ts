import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import fs from 'node:fs';
import { udpPortIsBound, waitUntilUdpPortBoundThenFreed } from '../../src/sip/udp-port-watch';

test('udpPortIsBound sees a live IPv4 socket and then a close', { skip: !fs.existsSync('/proc/net/udp') }, async () => {
    const socket = createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(0, '127.0.0.1', () => resolve());
    });
    const port = socket.address().port;
    try {
        assert.equal(udpPortIsBound(port), true);
    } finally {
        await new Promise<void>((resolve) => socket.close(() => resolve()));
    }
    assert.equal(udpPortIsBound(port), false);
});

test(
    'waitUntilUdpPortBoundThenFreed resolves after the consumer unbinds',
    { skip: !fs.existsSync('/proc/net/udp') },
    async () => {
        const socket = createSocket('udp4');
        await new Promise<void>((resolve, reject) => {
            socket.once('error', reject);
            socket.bind(0, '127.0.0.1', () => resolve());
        });
        const port = socket.address().port;
        const finished = waitUntilUdpPortBoundThenFreed(port, { pollMs: 20 });
        setTimeout(() => socket.close(), 40);
        assert.equal(await finished, 'freed');
    },
);
