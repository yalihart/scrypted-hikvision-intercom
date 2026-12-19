/**
 * Stream options for a HomeKit / Scrypted view of an active SIP call.
 *
 * Keep the camera stream id. The prebuffer mixin and HomeKit key off that id;
 * introducing a new id (sip-call) or a second stream in getVideoStreamOptions
 * can break the HomeKit session so Talk never reaches startIntercom.
 *
 * Never set refreshAt. The prebuffer mixin schedules
 *   when = refreshAt - Date.now() - 30_000
 * so refreshAt: Date.now() yields ~-30000 (immediate tight loop, Press #3),
 * and a later options object without refreshAt yields NaN (also immediate).
 * Ask HomeKit to switch media with onDeviceEvent, not with refreshAt.
 */

import type { FFmpegInput, ResponseMediaStreamOptions } from '@scrypted/sdk';

/** Delay the prebuffer mixin would use for this refreshAt. */
export function prebufferRefreshDelayMs(refreshAt: number | undefined, now: number): number {
    return (refreshAt as number) - now - 30_000;
}

/** Merge the camera stream identity with SIP playback, and disable prebuffer. */
export function sipPlaybackMediaOptions(
    stream: ResponseMediaStreamOptions,
    sip: FFmpegInput,
): ResponseMediaStreamOptions {
    const sipOpts = sip.mediaStreamOptions;
    const { refreshAt: _ignored, ...sipOptsRest } = sipOpts ?? {};
    return {
        ...stream,
        ...sipOptsRest,
        id: stream.id,
        name: stream.name,
        container: sipOpts?.container ?? 'sdp',
        prebuffer: 0,
        audio: sipOpts?.audio ?? stream.audio,
        video: sipOpts?.video ?? stream.video,
    };
}

/**
 * True when stream options actually changed and a VideoCamera event should
 * fire. The first snapshot (no previous value) is stored by the caller and
 * must not emit — that restart is what broke HomeKit Talk in Press #3/#4.
 */
export function videoStreamOptionsChanged(previous: unknown, next: unknown): boolean {
    if (previous === undefined) return false;
    return JSON.stringify(previous) !== JSON.stringify(next);
}
