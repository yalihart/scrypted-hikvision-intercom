/**
 * Video stays on RTSP: it is a standard stream that Scrypted's prebuffer, HomeKit and
 * WebRTC pipelines already consume. The SDK's own preview stream is a proprietary
 * PS stream and would need a demuxer (DESIGN.md §1).
 */

import type { ResponseMediaStreamOptions } from '@scrypted/sdk';
import type { DoorbellConfig } from './settings';

/** The main and sub streams of a Hikvision channel (101/102 for channel 1). */
export function streamOptions(channel: number): ResponseMediaStreamOptions[] {
    return [
        {
            id: `${channel}01`,
            name: 'Main stream',
            container: 'rtsp',
            video: { codec: 'h264' },
            audio: { codec: 'pcm_mulaw' },
        },
        {
            id: `${channel}02`,
            name: 'Sub stream',
            container: 'rtsp',
            video: { codec: 'h264' },
            audio: { codec: 'pcm_mulaw' },
        },
    ];
}

/**
 * RTSP URL for a stream, with credentials. The result contains the password: pass it
 * to Scrypted only, never to a log line.
 */
export function rtspUrl(
    config: Pick<DoorbellConfig, 'ip' | 'rtspPort' | 'username' | 'password'>,
    streamId: string,
): string {
    const auth = `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password)}@`;
    const host = config.ip.includes(':') ? `[${config.ip}]` : config.ip;
    return `rtsp://${auth}${host}:${config.rtspPort}/ISAPI/Streaming/channels/${streamId}`;
}

/**
 * RTSP URL for a stream, without credentials, for local apps to fill in themselves
 * (or to pass to a later in-plugin proxy).
 */
export function rtspUrlWithoutCredentials(config: Pick<DoorbellConfig, 'ip' | 'rtspPort'>, streamId: string): string {
    const host = config.ip.includes(':') ? `[${config.ip}]` : config.ip;
    return `rtsp://${host}:${config.rtspPort}/ISAPI/Streaming/channels/${streamId}`;
}
