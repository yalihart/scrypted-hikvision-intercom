/**
 * Configurable SIP media parameters for an indoor-station answer.
 *
 * Codec and ptime must also appear in the 200 OK; the RTP pacer uses the
 * same frame size. RTCP and source learning can be turned off without
 * changing the SDP.
 */

export const SIP_CODEC_PCMU = 'PCMU';
export const SIP_CODEC_PCMA = 'PCMA';
export const SIP_CODEC_CHOICES = [SIP_CODEC_PCMU, SIP_CODEC_PCMA] as const;
export type SipCodec = (typeof SIP_CODEC_CHOICES)[number];

export const SIP_PTIME_CHOICES = [10, 20, 30, 40] as const;
export type SipPtimeMs = (typeof SIP_PTIME_CHOICES)[number];
export const DEFAULT_SIP_PTIME_MS: SipPtimeMs = 20;
export const DEFAULT_SIP_CODEC: SipCodec = SIP_CODEC_PCMU;

export const PCMA_PAYLOAD_TYPE = 8;
export const PCMA_SILENCE = 0xd5;
export const PCMU_SILENCE = 0xff;
export const G711_CLOCK_RATE = 8000;

export type SipEncoding = 'pcmu' | 'pcma';

export interface SipMediaOptions {
    codec: SipCodec;
    ptimeMs: SipPtimeMs;
    rtcpEnabled: boolean;
    learnSource: boolean;
}

export const DEFAULT_SIP_MEDIA: SipMediaOptions = {
    codec: DEFAULT_SIP_CODEC,
    ptimeMs: DEFAULT_SIP_PTIME_MS,
    rtcpEnabled: true,
    learnSource: true,
};

export function sipEncoding(codec: SipCodec | SipEncoding): SipEncoding {
    return codec.toLowerCase() === 'pcma' ? 'pcma' : 'pcmu';
}

/** Bytes (and samples) in one G.711 frame at the given ptime. */
export function g711FrameBytes(ptimeMs: number): number {
    return (G711_CLOCK_RATE * ptimeMs) / 1000;
}

export function silenceByte(codec: SipCodec | SipEncoding): number {
    return sipEncoding(codec) === 'pcma' ? PCMA_SILENCE : PCMU_SILENCE;
}

export function staticPayloadType(codec: SipCodec | SipEncoding): number {
    return sipEncoding(codec) === 'pcma' ? PCMA_PAYLOAD_TYPE : 0;
}

/** 10, 20, 30, or 40 ms. Anything else (or empty) falls back to 20. */
export function parseSipPtimeMs(
    raw: string | number | null | undefined,
    fallback: SipPtimeMs = DEFAULT_SIP_PTIME_MS,
): SipPtimeMs {
    const value = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
    return (SIP_PTIME_CHOICES as readonly number[]).includes(value) ? (value as SipPtimeMs) : fallback;
}

export function parseSipCodec(raw: string | null | undefined, fallback: SipCodec = DEFAULT_SIP_CODEC): SipCodec {
    const trimmed = (raw ?? '').trim().toUpperCase();
    if ((SIP_CODEC_CHOICES as readonly string[]).includes(trimmed)) return trimmed as SipCodec;
    return fallback;
}

export function parseSipMediaOptions(raw: {
    codec?: string | null;
    ptimeMs?: string | number | null;
    rtcpEnabled?: boolean;
    learnSource?: boolean;
}): SipMediaOptions {
    return {
        codec: parseSipCodec(raw.codec),
        ptimeMs: parseSipPtimeMs(raw.ptimeMs),
        rtcpEnabled: raw.rtcpEnabled !== false,
        learnSource: raw.learnSource !== false,
    };
}
