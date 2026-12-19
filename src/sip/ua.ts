/**
 * In-process indoor SIP UA: UDP REGISTER + INVITE/CANCEL/BYE + optional answer.
 */

import { createSocket, type Socket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { CallDialogs, type DialogEvent } from './dialog';
import { parseSip, redactSip, startLine, type SipMessage } from './message';
import { RegistrationMachine } from './register';
import type { IndoorCallState, IndoorSipConfig, RegisterState, SipLogger } from './types';

export type UaEvent = DialogEvent;

export interface IndoorSipUaEvents {
    onEvent(listener: (event: UaEvent, message?: SipMessage) => void): () => void;
}

export type InterfaceMap = NodeJS.Dict<NetworkInterfaceInfo[]>;

export interface PickContactAddressOptions {
    /** Injected interface map (tests). Defaults to os.networkInterfaces(). */
    interfaces?: InterfaceMap;
    /** Leftover stored bind or other concrete LAN IPv4, used when preferred is empty or a wildcard. */
    storedIpv4?: string;
    /** Injected /proc/net/route text (tests). */
    defaultRouteTable?: string;
    /** Injected default-route interface name (tests). Wins over parsing the route table. */
    defaultRouteIface?: string;
    /** Injected reader for /proc/net/route (tests). */
    readDefaultRouteTable?: () => string | undefined;
}

/** docker*, veth*, br-*, tun*, and wg* are not used as the LAN Contact / API bind. */
export function isSkippedLanInterface(name: string): boolean {
    return /^(docker|veth|tun|wg)/.test(name) || name.startsWith('br-');
}

/** RFC 1918 IPv4, including only 172.16.0.0/12 (not every 172.* address). */
export function isRfc1918Ipv4(address: string): boolean {
    if (address.startsWith('10.') || address.startsWith('192.168.')) return true;
    const match = /^172\.(\d+)\./.exec(address);
    if (!match) return false;
    const octet = Number(match[1]);
    return octet >= 16 && octet <= 31;
}

/** The interface that carries the IPv4 default route (destination 00000000), skipping virtual NICs. */
export function parseDefaultRouteInterface(table: string): string | undefined {
    for (const line of table.split(/\r?\n/).slice(1)) {
        const cols = line.trim().split(/[\t ]+/);
        if (cols.length < 2) continue;
        const [iface, destination] = cols;
        if (destination !== '00000000' || !iface) continue;
        if (isSkippedLanInterface(iface)) continue;
        return iface;
    }
    return undefined;
}

function isIpv4Family(family: string | number): boolean {
    return family === 'IPv4' || family === 4;
}

function usableStoredIpv4(raw: string | undefined): string | undefined {
    const trimmed = (raw ?? '').trim();
    if (!trimmed || trimmed === '0.0.0.0' || trimmed.toLowerCase() === 'auto') return undefined;
    const parts = trimmed.split('.');
    if (parts.length !== 4 || parts[0] === '127') return undefined;
    if (!parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return undefined;
    return trimmed;
}

function readProcNetRoute(): string | undefined {
    try {
        return readFileSync('/proc/net/route', 'utf8');
    } catch {
        return undefined;
    }
}

function ipv4sOnInterface(nets: InterfaceMap, name: string): string[] {
    if (isSkippedLanInterface(name)) return [];
    const addresses: string[] = [];
    for (const info of nets[name] ?? []) {
        if (info.internal || !isIpv4Family(info.family)) continue;
        addresses.push(info.address);
    }
    return addresses;
}

/**
 * A reachable IPv4 to put in Contact (and the local API bind) when the
 * socket would otherwise listen on 0.0.0.0. Prefers an explicit preferred
 * address or a stored IPv4 (for example 192.168.1.50), then the IPv4 on the
 * interface that carries the default route, then any other RFC1918 address.
 * docker*, veth*, br-*, tun*, and wg* interfaces are skipped.
 */
export function pickContactAddress(preferred?: string, options?: PickContactAddressOptions): string | undefined {
    const trimmed = preferred?.trim();
    if (trimmed && trimmed !== '0.0.0.0' && trimmed !== '::') return trimmed;
    const stored = usableStoredIpv4(options?.storedIpv4);
    if (stored) return stored;

    const nets = options?.interfaces ?? networkInterfaces();
    const routeIface =
        options?.defaultRouteIface ??
        parseDefaultRouteInterface(
            options?.defaultRouteTable ?? options?.readDefaultRouteTable?.() ?? readProcNetRoute() ?? '',
        );

    if (routeIface) {
        const onRoute = ipv4sOnInterface(nets, routeIface);
        const privateOnRoute = onRoute.find(isRfc1918Ipv4);
        if (privateOnRoute) return privateOnRoute;
        if (onRoute[0]) return onRoute[0];
    }

    const candidates: string[] = [];
    for (const name of Object.keys(nets)) candidates.push(...ipv4sOnInterface(nets, name));
    return candidates.find(isRfc1918Ipv4) ?? candidates[0];
}

export class IndoorSipUa implements IndoorSipUaEvents {
    private socket: Socket | undefined;
    private registration: RegistrationMachine | undefined;
    private dialogs: CallDialogs | undefined;
    private timer: NodeJS.Timeout | undefined;
    private readonly listeners = new Set<(event: UaEvent, message?: SipMessage) => void>();
    private contactHost = '127.0.0.1';
    private registrarIp: string | undefined;
    private droppedPeers = 0;
    private lastPeerWarningAt = 0;
    private unparseable = 0;
    private lastUnparseableAt = 0;

    constructor(
        private config: IndoorSipConfig,
        private readonly log: SipLogger,
    ) {}

    get registerState(): RegisterState {
        return this.registration?.state ?? 'idle';
    }

    get callState(): IndoorCallState {
        return this.dialogs?.callState ?? 'idle';
    }

    get offerSdp(): string | undefined {
        return this.dialogs?.dialog?.body;
    }

    get remote(): { host: string; port: number } | undefined {
        const d = this.dialogs?.dialog;
        return d ? { host: d.host, port: d.port } : undefined;
    }

    onEvent(listener: (event: UaEvent, message?: SipMessage) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** Binds UDP, starts REGISTER. No-op when already running with the same config. */
    async start(): Promise<void> {
        if (!this.config.enabled) return;
        if (!this.config.password) {
            this.log.warn('Indoor SIP is enabled but the registration password is empty; not registering');
            return;
        }
        await this.stop();
        const bindAddress = this.config.bindAddress.trim() || '0.0.0.0';
        this.contactHost =
            pickContactAddress(this.config.contactAddress || (bindAddress !== '0.0.0.0' ? bindAddress : '')) ??
            bindAddress;
        const contact = `<sip:${this.config.number}@${this.contactHost}:${this.config.bindPort}>`;
        this.dialogs = new CallDialogs(contact, (n) =>
            randomBytes(Math.ceil(n / 2))
                .toString('hex')
                .slice(0, n),
        );
        this.registrarIp = await resolveRegistrarIp(this.config.registrarHost);
        const socket = createSocket('udp4');
        this.socket = socket;
        socket.on('message', (buf, rinfo) => {
            try {
                this.onDatagram(buf, rinfo);
            } catch (e) {
                this.log.warn(`Indoor SIP handler error: ${String(e)}`);
            }
        });
        socket.on('error', (err) => this.log.warn(`Indoor SIP socket: ${err.message}`));
        await new Promise<void>((resolve, reject) => {
            const onErr = (err: Error) => {
                socket.off('error', onErr);
                reject(err);
            };
            socket.once('error', onErr);
            socket.bind(this.config.bindPort, bindAddress === '0.0.0.0' ? undefined : bindAddress, () => {
                socket.off('error', onErr);
                resolve();
            });
        });
        this.registration = new RegistrationMachine(
            this.config,
            this.contactHost,
            {
                send: (raw) => this.send(raw, this.config.registrarHost, this.config.registrarPort),
                randomHex: (n) =>
                    randomBytes(Math.ceil(n / 2))
                        .toString('hex')
                        .slice(0, n),
            },
            this.log,
        );
        this.registration.start();
        this.timer = setInterval(() => this.registration?.tick(Date.now()), 1000);
        this.log.info(`Indoor SIP listening on ${bindAddress}:${this.config.bindPort} (Contact ${this.contactHost})`);
    }

    /** Unregisters (Expires 0) and closes the socket. */
    async stop(): Promise<void> {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        if (this.registration && this.registration.state === 'registered') {
            this.registration.unregister();
            await delay(400);
        }
        this.registration?.stop();
        this.registration = undefined;
        this.dialogs = undefined;
        await new Promise<void>((resolve) => {
            if (!this.socket) return resolve();
            this.socket.close(() => resolve());
            this.socket = undefined;
        });
    }

    /** 200 OK + SDP for a ringing INVITE. */
    answer(sdp: string): boolean {
        const result = this.dialogs?.answer(sdp);
        if (!result) return false;
        this.dispatch(result);
        return true;
    }

    hangup(): boolean {
        const result = this.dialogs?.hangup();
        if (!result) return false;
        this.dispatch(result);
        return true;
    }

    get remoteTerminated(): boolean {
        return this.dialogs?.remoteTerminated === true;
    }

    hasDialog(): boolean {
        return this.dialogs?.dialog !== undefined;
    }

    get hasPendingTerminate(): boolean {
        return this.dialogs?.hasPendingTerminate === true;
    }

    /**
     * Sends CANCEL (ring) or BYE (on call) and waits for a matching 200, or for
     * the doorbell to send BYE/CANCEL.
     */
    async terminateWait(
        timeoutMs: number,
    ): Promise<{ sent: 'bye' | 'reject' | 'none'; response: boolean; detail?: string }> {
        const state = this.callState;
        const result = this.dialogs?.beginTerminate();
        if (!result) return { sent: 'none', response: false, detail: 'no SIP dialog' };
        this.dispatch(result);
        if (state === 'ring') {
            // 603 Decline is a final response we sent; no 200 is expected from the doorbell.
            return { sent: 'reject', response: true, detail: '603 Decline sent' };
        }
        const response = await this.waitForTerminate(timeoutMs);
        return {
            sent: 'bye',
            response,
            detail: response ? 'bye 200 OK' : `no 200 for bye within ${timeoutMs}ms`,
        };
    }

    async retransmitWait(timeoutMs: number): Promise<{ response: boolean; detail?: string }> {
        const result = this.dialogs?.retransmitTerminate();
        if (!result) return { response: false, detail: 'nothing to retransmit' };
        this.dispatch(result);
        const response = await this.waitForTerminate(timeoutMs);
        return { response, detail: response ? 'retransmit 200 OK' : `no 200 for retransmit within ${timeoutMs}ms` };
    }

    forceClear(): void {
        this.dialogs?.forceClear();
    }

    resetRemoteTerminated(): void {
        this.dialogs?.resetRemoteTerminated();
    }

    private waitForTerminate(timeoutMs: number): Promise<boolean> {
        return new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
            const off = this.dialogs?.onTerminateResponse((ok) => finish(ok));
            function finish(ok: boolean): void {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                off?.();
                resolve(ok);
            }
        });
    }

    reject(): boolean {
        const result = this.dialogs?.reject();
        if (!result) return false;
        this.dispatch(result);
        return true;
    }

    private onDatagram(buf: Buffer, rinfo: { address: string; port: number }): void {
        const address = normalizeIp(rinfo.address);
        if (!this.isRegistrar(address)) {
            this.noteDroppedPeer(address);
            return;
        }
        const raw = buf.toString('utf8');
        let message: SipMessage;
        try {
            message = parseSip(raw);
        } catch (e) {
            this.noteUnparseable(String(e));
            return;
        }
        this.log.debug?.(`RECV ${address}:${rinfo.port} ${startLine(message)}\n${redactSip(raw)}`);
        if (message.kind === 'response') {
            if (this.dialogs?.handleResponse(message)) return;
            this.registration?.handleResponse(message);
            return;
        }
        const result = this.dialogs?.handleRequest(message, { host: address, port: rinfo.port });
        if (result) this.dispatch(result, message);
    }

    private isRegistrar(address: string): boolean {
        const allowed = this.registrarIp ?? this.config.registrarHost;
        return normalizeIp(address) === normalizeIp(allowed);
    }

    private noteDroppedPeer(address: string): void {
        this.droppedPeers += 1;
        const now = Date.now();
        if (now - this.lastPeerWarningAt < 10_000) return;
        this.lastPeerWarningAt = now;
        this.log.warn(`Indoor SIP dropped ${this.droppedPeers} datagram(s) from non-registrar hosts (last ${address})`);
    }

    private noteUnparseable(reason: string): void {
        this.unparseable += 1;
        const now = Date.now();
        if (now - this.lastUnparseableAt < 10_000) return;
        this.lastUnparseableAt = now;
        this.log.warn(`Indoor SIP dropped ${this.unparseable} unparseable datagram(s): ${reason}`);
    }

    private dispatch(
        result: { responses: Array<{ raw: string; host: string; port: number }>; event?: UaEvent },
        message?: SipMessage,
    ): void {
        for (const response of result.responses) this.send(response.raw, response.host, response.port);
        if (result.event) {
            for (const listener of this.listeners) {
                try {
                    listener(result.event, message);
                } catch (e) {
                    this.log.warn(`Indoor SIP event listener failed: ${String(e)}`);
                }
            }
        }
    }

    private send(raw: string, host: string, port: number): void {
        if (!this.socket) return;
        this.log.debug?.(`SENT ${host}:${port} ${redactSip(raw).split(/\r?\n/)[0] ?? ''}\n${redactSip(raw)}`);
        this.socket.send(raw, port, host);
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeIp(address: string): string {
    return address.startsWith('::ffff:') ? address.slice(7) : address;
}

/** Resolves the registrar to an IPv4 once at UA start. */
export async function resolveRegistrarIp(host: string): Promise<string> {
    const trimmed = host.trim();
    if (isIP(trimmed)) return normalizeIp(trimmed);
    const result = await lookup(trimmed, { family: 4 });
    return result.address;
}
