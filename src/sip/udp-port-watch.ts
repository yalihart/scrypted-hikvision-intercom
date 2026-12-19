/**
 * Watch a local UDP port (Linux /proc/net/udp) so a SIP playback session can
 * be closed when the consumer's FFmpeg exits. Probing by bind() is avoided:
 * it would steal the port from FFmpeg.
 */

import fs from 'node:fs';

/** True if any IPv4 UDP socket is currently bound to `port`. */
export function udpPortIsBound(port: number, procNetUdp = '/proc/net/udp'): boolean {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    let text: string;
    try {
        text = fs.readFileSync(procNetUdp, 'utf8');
    } catch {
        return false;
    }
    const hex = port.toString(16).toUpperCase().padStart(4, '0');
    for (const line of text.split('\n').slice(1)) {
        const local = line.trim().split(/\s+/)[1];
        const localPort = local?.split(':')[1];
        if (localPort?.toUpperCase() === hex) return true;
    }
    return false;
}

export async function waitUntilUdpPortBoundThenFreed(
    port: number,
    options: { signal?: AbortSignal; pollMs?: number; procNetUdp?: string } = {},
): Promise<'freed' | 'aborted'> {
    const pollMs = options.pollMs ?? 200;
    const procNetUdp = options.procNetUdp ?? '/proc/net/udp';
    const aborted = () => options.signal?.aborted === true;
    const bound = () => udpPortIsBound(port, procNetUdp);
    while (!aborted() && !bound()) await sleep(pollMs);
    if (aborted()) return 'aborted';
    while (!aborted() && bound()) await sleep(pollMs);
    return aborted() ? 'aborted' : 'freed';
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
