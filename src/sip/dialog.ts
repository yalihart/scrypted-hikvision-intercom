/**
 * INVITE / CANCEL / BYE handling for one indoor UA.
 *
 * INVITE -> 100 Trying then 180 Ringing (To-tag applied on 180).
 * CANCEL -> 200 OK to the CANCEL and 487 Request Terminated to the INVITE.
 * BYE    -> 200 OK (doorbell may send BYE ~1 ms after CANCEL; both are handled).
 * Answer -> 200 OK with SDP. Hang up -> BYE. ACK is accepted and not answered.
 */

import { formatSip, header, headers as headerValues, type SipMessage } from './message';
import type { IndoorCallState } from './types';

export type DialogEvent = 'ring' | 'cleared' | 'answered' | 'hangup';

export interface DialogResult {
    responses: Array<{ raw: string; host: string; port: number }>;
    event?: DialogEvent;
}

export interface InviteDialog {
    callId: string;
    cseq: string;
    branch?: string;
    from: string;
    to: string;
    toTag: string;
    contact?: string;
    via: string;
    uri: string;
    body: string;
    host: string;
    port: number;
    state: IndoorCallState;
    /** SDP sent in 200 OK, kept so a retransmitted INVITE can be answered again. */
    answerSdp?: string;
}

function respond(
    request: SipMessage,
    status: number,
    reason: string,
    opts: {
        toTag?: string;
        contact?: string;
        extra?: Array<{ name: string; value: string }>;
        body?: string;
        contentType?: string;
        cseq?: string;
    } = {},
): SipMessage {
    const to = header(request, 'To') ?? '';
    const toValue = opts.toTag && !/;\s*tag=/i.test(to) ? `${to};tag=${opts.toTag}` : to;
    const headers: SipMessage['headers'] = [];
    for (const via of headerValues(request, 'Via')) headers.push({ name: 'Via', value: via });
    const from = header(request, 'From');
    if (from) headers.push({ name: 'From', value: from });
    if (toValue) headers.push({ name: 'To', value: toValue });
    const callId = header(request, 'Call-ID');
    if (callId) headers.push({ name: 'Call-ID', value: callId });
    const cseq = opts.cseq ?? header(request, 'CSeq');
    if (cseq) headers.push({ name: 'CSeq', value: cseq });
    if (opts.contact) headers.push({ name: 'Contact', value: opts.contact });
    if (opts.extra) headers.push(...opts.extra);
    if (opts.body && opts.contentType) headers.push({ name: 'Content-Type', value: opts.contentType });
    return {
        kind: 'response',
        status,
        reason,
        headers,
        body: opts.body ?? '',
    };
}

export class CallDialogs {
    private current: InviteDialog | undefined;
    private pendingTerminate:
        { method: 'BYE' | 'CANCEL'; callId: string; cseq: string; raw: string; host: string; port: number } | undefined;
    private terminateListeners = new Set<(ok: boolean) => void>();
    /** Set when the doorbell sends BYE or CANCEL for this (or the just-ended) dialog. */
    remoteTerminated = false;
    private readonly endedCalls = new Map<string, { until: number; responses: DialogResult['responses'] }>();
    /** RFC 3261 Timer B: remember a terminated Call-ID so a late INVITE retransmit does not re-ring. */
    static readonly ENDED_CALL_TTL_MS = 32_000;

    constructor(
        private readonly contact: string,
        private readonly randomHex: (n: number) => string,
    ) {}

    get callState(): IndoorCallState {
        return this.current?.state ?? 'idle';
    }

    get dialog(): InviteDialog | undefined {
        return this.current;
    }

    get hasPendingTerminate(): boolean {
        return this.pendingTerminate !== undefined;
    }

    handleRequest(message: SipMessage, from: { host: string; port: number }): DialogResult {
        const method = message.method ?? '';
        if (method === 'INVITE') return this.onInvite(message, from);
        if (method === 'CANCEL') return this.onCancel(message, from);
        if (method === 'BYE') return this.onBye(message, from);
        if (method === 'ACK') return { responses: [] };
        if (method === 'OPTIONS' || method === 'NOTIFY' || method === 'MESSAGE') {
            return { responses: [{ raw: formatSip(respond(message, 200, 'OK')), host: from.host, port: from.port }] };
        }
        return {
            responses: [
                {
                    raw: formatSip(
                        respond(message, 405, 'Method Not Allowed', {
                            extra: [
                                {
                                    name: 'Allow',
                                    value: 'ACK, BYE, CANCEL, INVITE, MESSAGE, NOTIFY, OPTIONS, REGISTER',
                                },
                            ],
                        }),
                    ),
                    host: from.host,
                    port: from.port,
                },
            ],
        };
    }

    /** 200 OK with SDP for the ringing INVITE, or undefined if none is ringing. */
    answer(sdp: string, dest?: { host: string; port: number }): DialogResult | undefined {
        const inv = this.current;
        if (!inv || inv.state !== 'ring') return undefined;
        const fake: SipMessage = {
            kind: 'request',
            method: 'INVITE',
            uri: inv.uri,
            headers: [
                { name: 'Via', value: inv.via },
                { name: 'From', value: inv.from },
                { name: 'To', value: inv.to },
                { name: 'Call-ID', value: inv.callId },
                { name: 'CSeq', value: inv.cseq },
            ],
            body: inv.body,
        };
        const raw = formatSip(
            respond(fake, 200, 'OK', {
                toTag: inv.toTag,
                contact: this.contact,
                body: sdp,
                contentType: 'application/sdp',
            }),
        );
        inv.state = 'onCall';
        inv.answerSdp = sdp;
        return { responses: [{ raw, host: dest?.host ?? inv.host, port: dest?.port ?? inv.port }], event: 'answered' };
    }

    /** BYE for an answered or ringing dialog. */
    hangup(): DialogResult | undefined {
        const inv = this.current;
        if (!inv) return undefined;
        const cseqNum = (parseInt(inv.cseq, 10) || 1) + 1;
        const raw = formatSip({
            kind: 'request',
            method: 'BYE',
            uri: inv.contact
                ? `sip:${inv.contact.replace(/^<|>$/g, '').replace(/^sip:/, '')}`
                : `sip:${inv.host}:${inv.port}`,
            headers: [
                {
                    name: 'Via',
                    value: `SIP/2.0/UDP ${this.contactHostFromContact()};rport;branch=z9hG4bK${this.randomHex(12)}`,
                },
                { name: 'Max-Forwards', value: '70' },
                { name: 'From', value: /;\s*tag=/i.test(inv.to) ? inv.to : `${inv.to};tag=${inv.toTag}` },
                { name: 'To', value: inv.from },
                { name: 'Call-ID', value: inv.callId },
                { name: 'CSeq', value: `${cseqNum} BYE` },
            ],
            body: '',
        });
        const bye: DialogResult = {
            responses: [{ raw, host: inv.host, port: inv.port }],
            event: 'hangup',
        };
        this.rememberEnded(inv.callId, []);
        this.current = undefined;
        this.pendingTerminate = undefined;
        return bye;
    }

    /**
     * Ends a ringing INVITE with 603 Decline, or sends BYE after answer.
     * Clears a leftover remoteTerminated flag from a previous call. A BYE keeps
     * the dialog so a matching 200 can be observed.
     */
    beginTerminate(): DialogResult | undefined {
        this.remoteTerminated = false;
        const inv = this.current;
        if (!inv) return undefined;
        // We are the UAS: end a ringing INVITE with a final response, not CANCEL.
        if (inv.state === 'ring') return this.reject();
        return this.startOutboundBye(inv);
    }

    retransmitTerminate(): DialogResult | undefined {
        const pending = this.pendingTerminate;
        if (!pending) return undefined;
        return { responses: [{ raw: pending.raw, host: pending.host, port: pending.port }] };
    }

    onTerminateResponse(listener: (ok: boolean) => void): () => void {
        this.terminateListeners.add(listener);
        return () => this.terminateListeners.delete(listener);
    }

    /** 200 OK (or equivalent) for our outbound BYE. */
    handleResponse(message: SipMessage): boolean {
        if (message.kind !== 'response') return false;
        const pending = this.pendingTerminate;
        if (!pending) return false;
        const callId = header(message, 'Call-ID') ?? '';
        if (callId !== pending.callId) return false;
        const cseq = header(message, 'CSeq') ?? '';
        if (!cseq.toUpperCase().includes(pending.method)) return false;
        const cseqNum = parseInt(cseq, 10);
        const pendingNum = parseInt(pending.cseq, 10);
        if (Number.isFinite(cseqNum) && Number.isFinite(pendingNum) && cseqNum !== pendingNum) return false;
        const status = message.status ?? 0;
        if (status === 100) return true;
        const ok = status >= 200 && status < 300;
        this.pendingTerminate = undefined;
        this.notifyTerminate(ok);
        return true;
    }

    forceClear(): void {
        if (this.current) this.rememberEnded(this.current.callId, []);
        this.current = undefined;
        this.pendingTerminate = undefined;
        this.remoteTerminated = false;
        this.notifyTerminate(false);
    }

    resetRemoteTerminated(): void {
        this.remoteTerminated = false;
    }

    private startOutboundBye(inv: InviteDialog): DialogResult {
        const cseqNum = (parseInt(inv.cseq, 10) || 1) + 1;
        const raw = formatSip({
            kind: 'request',
            method: 'BYE',
            uri: inv.contact
                ? `sip:${inv.contact.replace(/^<|>$/g, '').replace(/^sip:/, '')}`
                : `sip:${inv.host}:${inv.port}`,
            headers: [
                {
                    name: 'Via',
                    value: `SIP/2.0/UDP ${this.contactHostFromContact()};rport;branch=z9hG4bK${this.randomHex(12)}`,
                },
                { name: 'Max-Forwards', value: '70' },
                { name: 'From', value: /;\s*tag=/i.test(inv.to) ? inv.to : `${inv.to};tag=${inv.toTag}` },
                { name: 'To', value: inv.from },
                { name: 'Call-ID', value: inv.callId },
                { name: 'CSeq', value: `${cseqNum} BYE` },
            ],
            body: '',
        });
        this.pendingTerminate = {
            method: 'BYE',
            callId: inv.callId,
            cseq: String(cseqNum),
            raw,
            host: inv.host,
            port: inv.port,
        };
        return { responses: [{ raw, host: inv.host, port: inv.port }] };
    }

    private notifyTerminate(ok: boolean): void {
        for (const listener of [...this.terminateListeners]) {
            try {
                listener(ok);
            } catch {
                // ignore
            }
        }
        this.terminateListeners.clear();
    }

    /** Reject a ringing INVITE with 603 Decline (UAS final response; not CANCEL). */
    reject(): DialogResult | undefined {
        const inv = this.current;
        if (!inv || inv.state !== 'ring') return undefined;
        const fake: SipMessage = {
            kind: 'request',
            method: 'INVITE',
            uri: inv.uri,
            headers: [
                { name: 'Via', value: inv.via },
                { name: 'From', value: inv.from },
                { name: 'To', value: inv.to },
                { name: 'Call-ID', value: inv.callId },
                { name: 'CSeq', value: inv.cseq },
            ],
            body: '',
        };
        const raw = formatSip(respond(fake, 603, 'Decline', { toTag: inv.toTag, contact: this.contact }));
        const result: DialogResult = {
            responses: [{ raw, host: inv.host, port: inv.port }],
            event: 'cleared',
        };
        this.rememberEnded(inv.callId, result.responses);
        this.current = undefined;
        return result;
    }

    private contactHostFromContact(): string {
        const m = this.contact.match(/sip:[^@]+@([^>]+)/i);
        return m?.[1] ?? '0.0.0.0:5061';
    }

    private onInvite(message: SipMessage, from: { host: string; port: number }): DialogResult {
        const callId = header(message, 'Call-ID') ?? '';
        const ended = this.lookupEnded(callId);
        if (ended) {
            if (ended.responses.length > 0) {
                return {
                    responses: ended.responses.map((r) => ({ ...r, host: from.host, port: from.port })),
                };
            }
            return this.unknownTransaction(message, from);
        }
        if (this.current && this.current.callId === callId) {
            return this.retransmitInvite(message, from);
        }
        if (this.current && (this.current.state === 'ring' || this.current.state === 'onCall')) {
            return {
                responses: [
                    {
                        raw: formatSip(respond(message, 486, 'Busy Here')),
                        host: from.host,
                        port: from.port,
                    },
                ],
            };
        }
        const cseq = header(message, 'CSeq') ?? '';
        const via = header(message, 'Via') ?? '';
        const toTag = this.randomHex(10);
        const contact = header(message, 'Contact');
        this.current = {
            callId,
            cseq,
            branch: viaBranch(via),
            from: header(message, 'From') ?? '',
            to: header(message, 'To') ?? '',
            toTag,
            contact: contact?.replace(/^<|>$/g, ''),
            via,
            uri: message.uri ?? '',
            body: message.body,
            host: from.host,
            port: from.port,
            state: 'ring',
        };
        this.remoteTerminated = false;
        const trying = formatSip(respond(message, 100, 'Trying'));
        const ringing = formatSip(respond(message, 180, 'Ringing', { toTag, contact: this.contact }));
        return {
            responses: [
                { raw: trying, host: from.host, port: from.port },
                { raw: ringing, host: from.host, port: from.port },
            ],
            event: 'ring',
        };
    }

    /** Resend 180 (or 200 if already answered) for a retransmitted INVITE; no new event. */
    private retransmitInvite(message: SipMessage, from: { host: string; port: number }): DialogResult {
        const inv = this.current!;
        if (inv.state === 'onCall' && inv.answerSdp) {
            const raw = formatSip(
                respond(message, 200, 'OK', {
                    toTag: inv.toTag,
                    contact: this.contact,
                    body: inv.answerSdp,
                    contentType: 'application/sdp',
                }),
            );
            return { responses: [{ raw, host: from.host, port: from.port }] };
        }
        const trying = formatSip(respond(message, 100, 'Trying'));
        const ringing = formatSip(respond(message, 180, 'Ringing', { toTag: inv.toTag, contact: this.contact }));
        return {
            responses: [
                { raw: trying, host: from.host, port: from.port },
                { raw: ringing, host: from.host, port: from.port },
            ],
        };
    }

    private onCancel(message: SipMessage, from: { host: string; port: number }): DialogResult {
        const inv = this.matchDialog(message, { matchBranch: true });
        if (!inv) return this.unknownTransaction(message, from);
        const responses: DialogResult['responses'] = [
            { raw: formatSip(respond(message, 200, 'OK', { toTag: inv.toTag })), host: from.host, port: from.port },
        ];
        if (inv.state === 'ring') {
            const fake: SipMessage = {
                kind: 'request',
                method: 'INVITE',
                uri: inv.uri,
                headers: [
                    { name: 'Via', value: inv.via },
                    { name: 'From', value: inv.from },
                    { name: 'To', value: inv.to },
                    { name: 'Call-ID', value: inv.callId },
                    { name: 'CSeq', value: inv.cseq },
                ],
                body: '',
            };
            responses.push({
                raw: formatSip(respond(fake, 487, 'Request Terminated', { toTag: inv.toTag, cseq: inv.cseq })),
                host: inv.host,
                port: inv.port,
            });
        }
        const wasRinging = inv.state === 'ring';
        if (wasRinging) {
            this.rememberEnded(inv.callId, responses);
            this.current = undefined;
            this.remoteTerminated = true;
            this.notifyTerminate(true);
        }
        // A CANCEL after the call was answered is not a hang-up; leave the dialog up.
        return { responses, event: wasRinging ? 'cleared' : undefined };
    }

    private onBye(message: SipMessage, from: { host: string; port: number }): DialogResult {
        const inv = this.matchDialog(message);
        if (!inv) return this.unknownTransaction(message, from);
        const event: DialogEvent = inv.state === 'onCall' ? 'hangup' : 'cleared';
        this.rememberEnded(inv.callId, []);
        this.current = undefined;
        this.remoteTerminated = true;
        this.notifyTerminate(true);
        return {
            responses: [
                {
                    raw: formatSip(respond(message, 200, 'OK', { toTag: inv.toTag })),
                    host: from.host,
                    port: from.port,
                },
            ],
            event,
        };
    }

    private matchDialog(message: SipMessage, opts: { matchBranch?: boolean } = {}): InviteDialog | undefined {
        const callId = header(message, 'Call-ID') ?? '';
        const inv = this.current?.callId === callId ? this.current : undefined;
        if (!inv) return undefined;
        if (opts.matchBranch) {
            const branch = viaBranch(header(message, 'Via') ?? '');
            if (inv.branch && branch && inv.branch !== branch) return undefined;
        }
        return inv;
    }

    private rememberEnded(callId: string, responses: DialogResult['responses']): void {
        if (!callId) return;
        this.pruneEnded();
        this.endedCalls.set(callId, { until: Date.now() + CallDialogs.ENDED_CALL_TTL_MS, responses });
    }

    private lookupEnded(callId: string): { until: number; responses: DialogResult['responses'] } | undefined {
        this.pruneEnded();
        return this.endedCalls.get(callId);
    }

    private pruneEnded(): void {
        const now = Date.now();
        for (const [id, entry] of this.endedCalls) {
            if (entry.until <= now) this.endedCalls.delete(id);
        }
    }

    private unknownTransaction(message: SipMessage, from: { host: string; port: number }): DialogResult {
        return {
            responses: [
                {
                    raw: formatSip(respond(message, 481, 'Call/Transaction Does Not Exist')),
                    host: from.host,
                    port: from.port,
                },
            ],
        };
    }
}

function viaBranch(via: string): string | undefined {
    return /branch=([^;]+)/i.exec(via)?.[1];
}
