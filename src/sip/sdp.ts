/**
 * SDP parse, codec selection, and answer construction for indoor SIP.
 *
 * The KV9503 INVITE lists G7221, OPUS/16000, PCMU, then PCMA. We answer with
 * PCMU only (G.711 µ-law, payload 0, 20 ms ptime, sendrecv). Asterisk's
 * working indoor-station path uses ulaw/alaw and not OPUS or G.722; Press #2
 * answered OPUS and two-way talk was silent even after the ACK. Video is
 * H.264 recvonly (we do not send camera video over SIP).
 */

export interface SdpRtpMap {
    payload: number;
    encoding: string;
    clockRate: number;
    channels?: number;
}

export interface SdpMedia {
    type: 'audio' | 'video' | string;
    port: number;
    protocol: string;
    payloads: number[];
    rtpmap: SdpRtpMap[];
    fmtp: Record<number, string>;
    direction: 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';
    connection?: string;
    attributes: string[];
}

export interface SdpSession {
    raw: string;
    origin?: string;
    sessionName?: string;
    connection?: string;
    attributes: string[];
    media: SdpMedia[];
}

export interface AudioChoice {
    payload: number;
    encoding: 'pcmu' | 'pcma';
    clockRate: number;
    rtpmap: string;
}

export interface VideoChoice {
    payload: number;
    fmtp?: string;
}

const PCMU = 'pcmu';
const PCMA = 'pcma';

function parseRtpmap(value: string): SdpRtpMap | undefined {
    const match = /^(\d+)\s+([\w-]+)\/(\d+)(?:\/(\d+))?/.exec(value);
    if (!match) return undefined;
    return {
        payload: parseInt(match[1], 10),
        encoding: match[2],
        clockRate: parseInt(match[3], 10),
        channels: match[4] ? parseInt(match[4], 10) : undefined,
    };
}

/** Parses a session description. Unknown lines are kept as attributes. */
export function parseSdp(body: string): SdpSession {
    const session: SdpSession = { raw: body, attributes: [], media: [] };
    let current: SdpMedia | undefined;
    for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line[1] !== '=') continue;
        const type = line[0];
        const value = line.slice(2);
        if (type === 'o') session.origin = value;
        else if (type === 's') session.sessionName = value;
        else if (type === 'c' && !current) session.connection = value;
        else if (type === 'c' && current) current.connection = value;
        else if (type === 'm') {
            const parts = value.split(/\s+/);
            current = {
                type: parts[0],
                port: parseInt(parts[1], 10),
                protocol: parts[2],
                payloads: parts
                    .slice(3)
                    .map((p) => parseInt(p, 10))
                    .filter((n) => !Number.isNaN(n)),
                rtpmap: [],
                fmtp: {},
                direction: 'sendrecv',
                attributes: [],
            };
            session.media.push(current);
        } else if (type === 'a') {
            if (current) {
                if (value === 'sendrecv' || value === 'sendonly' || value === 'recvonly' || value === 'inactive') {
                    current.direction = value;
                } else if (value.startsWith('rtpmap:')) {
                    const map = parseRtpmap(value.slice('rtpmap:'.length));
                    if (map) current.rtpmap.push(map);
                } else if (value.startsWith('fmtp:')) {
                    const rest = value.slice('fmtp:'.length);
                    const sp = rest.indexOf(' ');
                    const pt = parseInt((sp < 0 ? rest : rest.slice(0, sp)).trim(), 10);
                    if (!Number.isNaN(pt)) current.fmtp[pt] = (sp < 0 ? '' : rest.slice(sp + 1)).trim();
                } else {
                    current.attributes.push(value);
                }
            } else {
                session.attributes.push(value);
            }
        }
    }
    return session;
}

/** Connection address from a c= line ("IN IP4 192.168.1.20"), or undefined. */
/** Dotted IPv4, each octet 0–255. Rejects hostnames and ffmpeg URL options. */
export const IPV4_LITERAL = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export function connectionAddress(line: string | undefined): string | undefined {
    const match = line?.match(/IN\s+IP4\s+(\S+)/i);
    const ip = match?.[1];
    if (!ip || !IPV4_LITERAL.test(ip)) return undefined;
    return ip;
}

export function isSafeRtpPort(port: number): boolean {
    return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** True when the SDP media destination is a dotted IPv4 equal to the allowed host, with a unprivileged port. */
export function mediaDestinationAllowed(ip: string, port: number, allowedIp: string): boolean {
    return IPV4_LITERAL.test(ip) && ip === allowedIp && isSafeRtpPort(port);
}

function audioMaps(offer: SdpSession): SdpRtpMap[] {
    const audio = offer.media.find((m) => m.type === 'audio');
    if (!audio) return [];
    const listed = new Set(audio.payloads);
    const fromMap = audio.rtpmap.filter((m) => listed.has(m.payload));
    const staticMaps: SdpRtpMap[] = [];
    if (audio.payloads.includes(0)) staticMaps.push({ payload: 0, encoding: 'PCMU', clockRate: 8000 });
    if (audio.payloads.includes(8)) staticMaps.push({ payload: 8, encoding: 'PCMA', clockRate: 8000 });
    const seen = new Set(fromMap.map((m) => m.payload));
    return fromMap.concat(staticMaps.filter((m) => !seen.has(m.payload)));
}

function g711Kind(m: SdpRtpMap): 'pcmu' | 'pcma' | undefined {
    const encoding = m.encoding.toLowerCase();
    // An explicit rtpmap name wins over the static PT (PT 0 is PCMU only
    // when the name is missing or already PCMU, not when it says PCMA or OPUS).
    if (encoding === PCMU) return 'pcmu';
    if (encoding === PCMA) return 'pcma';
    if (encoding) return undefined;
    if (m.payload === 0) return 'pcmu';
    if (m.payload === 8) return 'pcma';
    return undefined;
}

/**
 * Picks G.711 from the offer. Honours the payload type the offer used
 * (static 0/8, or a dynamic PT with an rtpmap on the m-line). Prefers
 * the requested codec when both are offered, then the other G.711,
 * then static 0/8 over a dynamic PT of the same encoding. Returns
 * undefined if the offer has neither PCMU nor PCMA — we do not fall
 * back to OPUS or G.722.
 */
export function selectAudio(offer: SdpSession, preferred: 'pcmu' | 'pcma' = 'pcmu'): AudioChoice | undefined {
    const maps = audioMaps(offer)
        .map((m) => ({ map: m, kind: g711Kind(m) }))
        .filter((m): m is { map: SdpRtpMap; kind: 'pcmu' | 'pcma' } => m.kind !== undefined);
    if (!maps.length) return undefined;
    const pick = (kind: 'pcmu' | 'pcma') =>
        maps.find((m) => m.kind === kind && m.map.payload === (kind === 'pcmu' ? 0 : 8)) ??
        maps.find((m) => m.kind === kind);
    const chosen = pick(preferred) ?? pick(preferred === 'pcmu' ? 'pcma' : 'pcmu');
    if (!chosen) return undefined;
    // Always advertise G.711 at 8 kHz, even if the offer's rtpmap clock was wrong.
    const clockRate = 8000;
    const name = chosen.kind === 'pcma' ? 'PCMA' : 'PCMU';
    return {
        payload: chosen.map.payload,
        encoding: chosen.kind,
        clockRate,
        rtpmap: `${chosen.map.payload} ${name}/${clockRate}`,
    };
}

/** Picks H.264 (payload from the offer, default 96) if a video m-line is present. */
export function selectVideo(offer: SdpSession): VideoChoice | undefined {
    const video = offer.media.find((m) => m.type === 'video' && m.port > 0);
    if (!video) return undefined;
    const h264 = video.rtpmap.find((m) => m.encoding.toUpperCase() === 'H264');
    const payload = h264?.payload ?? (video.payloads.includes(96) ? 96 : video.payloads[0]);
    if (payload === undefined) return undefined;
    return { payload, fmtp: video.fmtp[payload] };
}

export interface AnswerSdpOptions {
    originId: string;
    localIp: string;
    audioPort: number;
    videoPort?: number;
    sessionName?: string;
    /** Audio direction in the 200 OK. Default sendrecv. Use inactive for signaling-only. */
    audioDirection?: 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';
    /** Video direction. Default recvonly (we do not send camera video over SIP). */
    videoDirection?: 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';
    /** Preferred G.711 when the offer lists both. Default PCMU. */
    preferredAudio?: 'pcmu' | 'pcma';
    /** Packetization time in the answer, 10/20/30/40. Default 20. */
    ptimeMs?: number;
}

/** Hikvision private-SIP session attributes worth echoing in a 200 OK. */
const HIKVISION_SDP_ATTR = /^(doorFloor|responseType|doorType|isSpecialType|isConfirm|version|lockNum|isCall)(:|$)/;

export function hikvisionSessionAttributes(offer: SdpSession): string[] {
    return offer.attributes.filter((a) => HIKVISION_SDP_ATTR.test(a));
}

function ptimeLine(ptimeMs: number | undefined): number {
    return ptimeMs === 10 || ptimeMs === 20 || ptimeMs === 30 || ptimeMs === 40 ? ptimeMs : 20;
}

/** Builds a 200 OK SDP: chosen audio, H.264 when offered. */
export function buildAnswerSdp(offer: SdpSession, options: AnswerSdpOptions): string | undefined {
    const audio = selectAudio(offer, options.preferredAudio ?? 'pcmu');
    if (!audio) return undefined;
    const video = selectVideo(offer);
    const sessionName = options.sessionName ?? 'Talk session';
    const audioDirection = options.audioDirection ?? 'sendrecv';
    const videoDirection = options.videoDirection ?? 'recvonly';
    const lines = [
        'v=0',
        `o=${options.originId} 0 0 IN IP4 ${options.localIp}`,
        `s=${sessionName}`,
        `c=IN IP4 ${options.localIp}`,
        't=0 0',
        ...hikvisionSessionAttributes(offer).map((a) => `a=${a}`),
        `m=audio ${options.audioPort} RTP/AVP ${audio.payload}`,
        `a=rtpmap:${audio.rtpmap}`,
        `a=ptime:${ptimeLine(options.ptimeMs)}`,
        `a=${audioDirection}`,
    ];
    if (video && options.videoPort) {
        lines.push(`m=video ${options.videoPort} RTP/AVP ${video.payload}`);
        lines.push(`a=rtpmap:${video.payload} H264/90000`);
        if (video.fmtp) lines.push(`a=fmtp:${video.payload} ${video.fmtp}`);
        lines.push(`a=${videoDirection}`);
    }
    return lines.join('\r\n') + '\r\n';
}

/**
 * RTCP port for the offered audio stream: a=rtcp when present, otherwise
 * the RTP port + 1 (RFC 3550).
 */
export function offerRtcpPort(offer: SdpSession): number | undefined {
    const audio = offer.media.find((m) => m.type === 'audio');
    if (!audio) return undefined;
    const attr = audio.attributes.find((a) => a.startsWith('rtcp:'));
    if (attr) {
        const match = /^rtcp:(\d+)/.exec(attr);
        const port = match ? parseInt(match[1], 10) : NaN;
        if (isSafeRtpPort(port)) return port;
    }
    const implied = audio.port + 1;
    return audio.port > 0 && isSafeRtpPort(implied) ? implied : undefined;
}

/** Remote media addresses and ports from the offer, for the RTP bridge. */
export function offerDestinations(offer: SdpSession): { ip?: string; audioPort?: number; videoPort?: number } {
    const ip = connectionAddress(offer.connection) ?? connectionAddress(offer.media[0]?.connection);
    const audio = offer.media.find((m) => m.type === 'audio');
    const video = offer.media.find((m) => m.type === 'video' && m.port > 0);
    return { ip, audioPort: audio?.port, videoPort: video?.port };
}
