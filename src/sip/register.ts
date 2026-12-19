/**
 * Indoor REGISTER state machine. Owns no socket: the UA sends and delivers
 * responses. Refresh and failure backoff are driven by tick(now).
 */

import { authorizationHeader, indoorDigestUri, parseDigestChallenge, type DigestChallenge } from './digest';
import { formatSip, header, type SipMessage } from './message';
import type { IndoorSipConfig, RegisterState, SipLogger } from './types';

export interface RegisterHooks {
    send(raw: string): void;
    randomHex(bytes: number): string;
}

const MAX_BACKOFF_MS = 60_000;
const FIRST_BACKOFF_MS = 5_000;
/**
 * How long one REGISTER may wait for a final response (each REGISTER, including
 * the authenticated one sent after a 401/407, gets its own window). The KV9503
 * answers within tens of milliseconds on the LAN, so 8 s is generous, and it
 * stays below the 30 s refresh interval so a lost refresh reply is retried
 * before the next refresh would have been due.
 */
const TRANSACTION_TIMEOUT_MS = 8_000;

function regXml(config: IndoorSipConfig): string {
    return (
        '\n<regXML>\n' +
        '<version>V2.0.0</version>\n' +
        `<regDevName>${config.regDevName}</regDevName>\n` +
        `<regDevSerial>${config.regDevSerial}</regDevSerial>\n` +
        `<regDevMacAddr>${config.regDevMac}</regDevMacAddr>\n` +
        '</regXML>'
    );
}

/** Builds a REGISTER (with optional Digest Authorization). */
export function buildRegister(
    config: IndoorSipConfig,
    opts: {
        contactHost: string;
        cseq: number;
        expires: number;
        callId: string;
        fromTag: string;
        branch: string;
        authorization?: string;
    },
): string {
    const { number, registrarHost, registrarPort, displayName, userAgent } = config;
    const body = regXml(config);
    const msg: SipMessage = {
        kind: 'request',
        method: 'REGISTER',
        uri: `sip:${registrarHost}:${registrarPort}`,
        headers: [
            {
                name: 'Via',
                value: `SIP/2.0/UDP ${opts.contactHost}:${config.bindPort};rport;branch=z9hG4bK${opts.branch}`,
            },
            { name: 'Max-Forwards', value: '70' },
            { name: 'Contact', value: `<sip:${number}@${opts.contactHost}:${config.bindPort}>` },
            { name: 'To', value: `""<sip:${number}@${registrarHost}:${registrarPort}>` },
            {
                name: 'From',
                value: `"${displayName}"<sip:${number}@${registrarHost}:${registrarPort}>;tag=${opts.fromTag}`,
            },
        ],
        body,
    };
    if (opts.authorization) msg.headers.push({ name: 'Authorization', value: opts.authorization });
    msg.headers.push(
        { name: 'Call-ID', value: opts.callId },
        { name: 'CSeq', value: `${opts.cseq} REGISTER` },
        { name: 'Expires', value: String(opts.expires) },
        { name: 'User-Agent', value: userAgent },
        { name: 'Content-Type', value: 'application/xml' },
    );
    return formatSip(msg);
}

export class RegistrationMachine {
    state: RegisterState = 'idle';
    private cseq = 1;
    private readonly callId: string;
    private readonly fromTag: string;
    private nextAt = 0;
    private backoffMs = FIRST_BACKOFF_MS;
    private pendingExpires = 0;
    private lastChallenge: DigestChallenge | undefined;
    private consecutiveChallenges = 0;
    /** When the current transaction must have a final response, while registering/authenticating. */
    private deadlineAt = 0;
    /** The CSeq of the unauthenticated REGISTER that opened the current transaction. */
    private txnFirstCseq = 1;
    /** Expires of the last registration the registrar confirmed with 200, and when. */
    private grantedExpiresSec = 0;
    private registeredAt = 0;
    /** Set by stop(): no more sends, and late responses are ignored. */
    private stopped = false;
    /** Refresh REGISTERs that timed out since the last successful registration. */
    private refreshTimeouts = 0;
    /** The outstanding REGISTER timed out; a late final reply to it may still be accepted. */
    private timedOut = false;
    static readonly TRANSACTION_TIMEOUT_MS = TRANSACTION_TIMEOUT_MS;
    /** Consecutive 401/407 responses allowed before the UA goes to failed. */
    static readonly MAX_CHALLENGES = 2;

    constructor(
        private config: IndoorSipConfig,
        private readonly contactHost: string,
        private readonly hooks: RegisterHooks,
        private readonly log: SipLogger,
    ) {
        this.callId = hooks.randomHex(16);
        this.fromTag = hooks.randomHex(10);
    }

    /** Starts (or restarts) registration. */
    start(now = Date.now()): void {
        this.stopped = false;
        this.backoffMs = FIRST_BACKOFF_MS;
        this.sendRegister(this.config.expiresSec, now);
    }

    /** Sends Expires: 0 and waits for the caller to deliver the 200. */
    unregister(now = Date.now()): void {
        if (this.stopped) return;
        this.cseq += 1;
        this.sendRegister(0, now);
    }

    /**
     * Stops the machine for good (UA shutdown): nothing is sent afterwards, tick()
     * does nothing, and late responses are ignored. Call start() to reuse it.
     */
    stop(): void {
        this.stopped = true;
        this.state = 'idle';
    }

    /** True while a REGISTER is waiting for its final response. */
    private get pending(): boolean {
        return this.state === 'registering' || this.state === 'authenticating';
    }

    /** True while the registrar's last confirmed registration has not expired. */
    private grantValid(now: number): boolean {
        return this.grantedExpiresSec > 0 && now < this.registeredAt + this.grantedExpiresSec * 1000;
    }

    /** Refresh, retry, or time out an unanswered REGISTER when due. */
    tick(now: number): void {
        if (this.stopped || this.state === 'idle') return;
        if (this.pending) {
            if (now >= this.deadlineAt) this.onTimeout(now);
            return;
        }
        if (now < this.nextAt) return;
        if (this.state === 'registered' && this.pendingExpires > 0) {
            this.cseq += 1;
            this.sendRegister(this.config.expiresSec, now);
            return;
        }
        if (this.state === 'failed' || this.state === 'unregistered') {
            this.cseq += 1;
            this.sendRegister(this.config.expiresSec, now);
        }
    }

    /** Handles a SIP response. Returns true if it was a REGISTER response. */
    handleResponse(message: SipMessage, now = Date.now()): boolean {
        if (message.kind !== 'response') return false;
        const cseq = header(message, 'CSeq') ?? '';
        if (!/REGISTER/i.test(cseq)) return false;
        const callId = header(message, 'Call-ID') ?? '';
        if (callId !== this.callId) return false;
        if (this.stopped) return true;
        const cseqNum = parseInt(cseq, 10);
        if (!Number.isFinite(cseqNum)) return false;
        const status = message.status ?? 0;
        if (cseqNum !== this.cseq) return this.handleEarlierResponse(cseqNum, status, now);
        if (status < 200) return true;
        // Nothing is outstanding: only a late final reply to a REGISTER that timed out still counts;
        // anything else is a duplicate of an already handled response.
        if (!this.pending && !this.timedOut) return true;
        if (status === 401 || status === 407) {
            this.consecutiveChallenges += 1;
            if (this.consecutiveChallenges >= RegistrationMachine.MAX_CHALLENGES) {
                this.log.warn('REGISTER challenge retry cap reached');
                this.fail(now);
                return true;
            }
            const raw = header(message, status === 401 ? 'WWW-Authenticate' : 'Proxy-Authenticate');
            if (!raw) {
                this.log.warn('REGISTER challenge missing WWW-Authenticate');
                this.fail(now);
                return true;
            }
            try {
                this.lastChallenge = parseDigestChallenge(raw);
            } catch (e) {
                this.log.warn(`REGISTER challenge could not be parsed: ${String(e)}`);
                this.fail(now);
                return true;
            }
            this.cseq += 1;
            try {
                this.sendRegister(this.pendingExpires, now, this.lastChallenge);
            } catch (e) {
                this.log.warn(`REGISTER challenge failed: ${String(e)}`);
                this.fail(now);
                return true;
            }
            return true;
        }
        if (status === 200) {
            this.consecutiveChallenges = 0;
            this.backoffMs = FIRST_BACKOFF_MS;
            this.timedOut = false;
            if (this.pendingExpires === 0) {
                this.state = 'unregistered';
                this.log.info('Indoor SIP unregistered');
                return true;
            }
            this.state = 'registered';
            this.grantedExpiresSec = this.grantedExpires(message);
            this.registeredAt = now;
            this.refreshTimeouts = 0;
            this.nextAt = now + this.config.refreshSec * 1000;
            this.log.info(`Indoor SIP registered as ${this.config.number} (refresh ${this.config.refreshSec}s)`);
            return true;
        }
        this.timedOut = false;
        this.log.warn(`REGISTER failed: SIP/2.0 ${status} ${message.reason ?? ''}`.trim());
        this.fail(now);
        return true;
    }

    /**
     * A response for an earlier CSeq of this Call-ID. Only a final 2xx for the
     * current transaction counts, and only while its authenticated REGISTER is
     * still outstanding or timed out: the registrar did accept that REGISTER
     * even though its reply arrived late. Anything else older is stale.
     */
    private handleEarlierResponse(cseqNum: number, status: number, now: number): boolean {
        const sameTransaction = cseqNum === this.txnFirstCseq && cseqNum < this.cseq;
        if (!sameTransaction || status < 200 || status >= 300) return true;
        if (!(this.state === 'authenticating' || this.timedOut)) return true;
        this.timedOut = false;
        if (this.pendingExpires === 0) {
            this.state = 'unregistered';
            return true;
        }
        this.consecutiveChallenges = 0;
        this.backoffMs = FIRST_BACKOFF_MS;
        this.refreshTimeouts = 0;
        const wasRegistered = this.state === 'registered';
        this.state = 'registered';
        this.grantedExpiresSec = this.pendingExpires;
        this.registeredAt = now;
        if (!wasRegistered) {
            this.nextAt = now + this.config.refreshSec * 1000;
            this.log.info(`Indoor SIP registered as ${this.config.number} (late reply to CSeq ${cseqNum})`);
        }
        return true;
    }

    /** The Expires the registrar granted (Contact expires= or Expires header), else the one we asked for. */
    private grantedExpires(message: SipMessage): number {
        const contact = header(message, 'Contact') ?? '';
        const fromContact = /expires\s*=\s*(\d+)/i.exec(contact)?.[1];
        const raw = fromContact ?? header(message, 'Expires');
        const value = raw === undefined ? NaN : parseInt(raw, 10);
        return Number.isFinite(value) && value > 0 ? value : this.pendingExpires;
    }

    private onTimeout(now: number): void {
        this.timedOut = true;
        const waited = Math.round(TRANSACTION_TIMEOUT_MS / 1000);
        if (this.pendingExpires === 0) {
            // Unregister (Expires: 0) during shutdown: nothing to retry.
            this.log.warn(`Indoor SIP unregister got no reply within ${waited}s (CSeq ${this.cseq})`);
            this.state = 'unregistered';
            return;
        }
        if (this.grantValid(now)) {
            // A refresh was lost, but the registrar still holds the previous registration.
            // Stay "registered" (rings keep working) and refresh again soon.
            this.refreshTimeouts += 1;
            const retryMs = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (this.refreshTimeouts - 1));
            this.state = 'registered';
            this.nextAt = now + retryMs;
            this.log.warn(
                `Indoor SIP refresh got no reply within ${waited}s (CSeq ${this.cseq}); still registered, retrying in ${retryMs / 1000}s`,
            );
            return;
        }
        this.log.warn(
            `Indoor SIP REGISTER got no reply within ${waited}s (CSeq ${this.cseq}, state ${this.state}); retrying with backoff`,
        );
        this.fail(now);
    }

    private fail(now: number): void {
        this.state = 'failed';
        this.nextAt = now + this.backoffMs;
        this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    }

    private sendRegister(expires: number, now: number, challenge?: DigestChallenge): void {
        if (this.stopped) return;
        this.pendingExpires = expires;
        this.timedOut = false;
        if (!challenge) {
            this.consecutiveChallenges = 0;
            this.txnFirstCseq = this.cseq;
        }
        // Each REGISTER gets its own window for a final response.
        this.deadlineAt = now + TRANSACTION_TIMEOUT_MS;
        this.state = challenge ? 'authenticating' : 'registering';
        let authorization: string | undefined;
        if (challenge) {
            const uri = indoorDigestUri(this.config.number, this.config.registrarHost, this.config.registrarPort);
            authorization = authorizationHeader({
                username: this.config.number,
                password: this.config.password,
                method: 'REGISTER',
                uri,
                challenge,
            });
        }
        const raw = buildRegister(this.config, {
            contactHost: this.contactHost,
            cseq: this.cseq,
            expires,
            callId: this.callId,
            fromTag: this.fromTag,
            branch: this.hooks.randomHex(12),
            authorization,
        });
        try {
            this.hooks.send(raw);
        } catch (e) {
            // A send error must not leave the machine waiting for a reply that can never come.
            this.log.warn(`Indoor SIP REGISTER could not be sent: ${String(e)}`);
            if (expires === 0) this.state = 'unregistered';
            else this.onTimeout(now);
        }
    }
}
