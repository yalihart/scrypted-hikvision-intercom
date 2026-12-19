/**
 * Maps SDK unlock types and ACS codes onto a stable API enum, so local apps
 * and SSE clients do not have to know Hikvision's numbers.
 *
 * NET_DVR_UNLOCK_RECORD_INFO.byUnlockType is the primary source (0x1132 unlock
 * log). ACS major/minor pairs (COMM_ALARM_ACS) are a fallback when no type is
 * present. Values that are not in the table become "other"; the raw numbers
 * stay on the event for debugging.
 */

/** How the visitor or resident opened the door. */
export type UnlockSource =
    'face' | 'card' | 'fingerprint' | 'password' | 'exit_button' | 'remote' | 'platform' | 'sip_call' | 'other';

const UNLOCK_TYPE_MAP: Record<number, UnlockSource> = {
    1: 'password',
    2: 'password', // duress PIN
    3: 'card',
    4: 'remote', // householder / indoor station
    5: 'platform',
    6: 'remote', // Bluetooth
    7: 'other', // QR code
    8: 'face',
    9: 'fingerprint',
};

/**
 * Console / description labels for byUnlockType. Kept so existing log lines
 * stay readable ("unlocked by face") while the API uses the enum.
 */
export const UNLOCK_TYPE_LABELS: Record<number, string> = {
    1: 'password',
    2: 'duress code',
    3: 'card',
    4: 'householder',
    5: 'platform',
    6: 'Bluetooth',
    7: 'QR code',
    8: 'face',
    9: 'fingerprint',
};

/**
 * ACS major/minor pairs that identify an unlock method when the event did not
 * arrive as a video-intercom unlock log. Major 5 is MAJOR_EVENT (alarm).
 * These are the well-known ISAPI / HCNetSDK minors; unknown pairs stay other.
 */
const ACS_UNLOCK_MAP: Record<string, UnlockSource> = {
    '5,21': 'other', // MINOR_LOCK_OPEN, method not specified
    '5,1': 'password',
    '5,2': 'card',
    '5,16': 'card',
    '5,38': 'fingerprint',
    '5,39': 'password',
    '5,75': 'face',
    '5,76': 'face',
};

/** Maps a video-intercom unlock-log type to the API enum. */
export function unlockSourceFromType(unlockType: number): UnlockSource {
    return UNLOCK_TYPE_MAP[unlockType] ?? 'other';
}

/** Human-readable label for logs; falls back to "type N". */
export function unlockTypeLabel(unlockType: number): string {
    return UNLOCK_TYPE_LABELS[unlockType] ?? `type ${unlockType}`;
}

/** Maps an ACS major/minor pair to the API enum when it represents an unlock. */
export function unlockSourceFromAcs(major: number, minor: number): UnlockSource | undefined {
    return ACS_UNLOCK_MAP[`${major},${minor}`];
}

/**
 * A person or card identifier from the unlock record's control-source field
 * (byControlSrc). Empty or placeholder values are omitted.
 */
export function identifyUnlockActor(
    source: UnlockSource,
    controlSource: string | undefined,
): { person?: string; card?: string } {
    const value = controlSource?.trim();
    if (!value) return {};
    if (source === 'card') return { card: value };
    return { person: value };
}
