/**
 * Picture attachment on COMM_UPLOAD_VIDEO_INTERCOM_EVENT (0x1132).
 *
 * On the KV9503 the struct is 568 bytes. dwPicDataLen sits at offset 84 and
 * pImage (a heap pointer) at offset 88, as recorded in alarms-kv9503.json.
 * The JPEG itself is not inline; the SDK worker follows the pointer.
 */

/** Offset of dwPicDataLen in NET_DVR_VIDEO_INTERCOM_EVENT (observed). */
export const INTERCOM_EVENT_PIC_LEN_OFFSET = 84;
/** Offset of pImage / pPicData (8-byte pointer on the platforms we run). */
export const INTERCOM_EVENT_PIC_PTR_OFFSET = 88;
/** Refuse to copy anything larger than a CaptureJPEG buffer. */
export const MAX_ALARM_PICTURE_BYTES = 4 * 1024 * 1024;

/** Length of the picture buffer described by a video-intercom event, or 0. */
export function intercomEventPictureLength(bytes: Uint8Array): number {
    if (bytes.length < INTERCOM_EVENT_PIC_PTR_OFFSET) return 0;
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
        INTERCOM_EVENT_PIC_LEN_OFFSET,
        true,
    );
    if (!Number.isInteger(length) || length <= 0 || length > MAX_ALARM_PICTURE_BYTES) return 0;
    return length;
}

/** The pImage pointer as a bigint, or 0n if missing. */
export function intercomEventPicturePointer(bytes: Uint8Array): bigint {
    if (bytes.length < INTERCOM_EVENT_PIC_PTR_OFFSET + 8) return 0n;
    if (intercomEventPictureLength(bytes) === 0) return 0n;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
        INTERCOM_EVENT_PIC_PTR_OFFSET,
        true,
    );
}

/** True if a buffer starts with a JPEG SOI marker. */
export function isJpeg(bytes: Uint8Array): boolean {
    return bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
}
