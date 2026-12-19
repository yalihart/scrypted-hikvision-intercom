/** Configuration for the indoor SIP UA. Passwords are never logged. */
export interface IndoorSipConfig {
    enabled: boolean;
    /** Indoor extension, default 10010110001. */
    number: string;
    /** Registration password (Scrypted password setting). */
    password: string;
    /** UDP bind address (default 0.0.0.0). */
    bindAddress: string;
    bindPort: number;
    /** Host advertised in Contact/Via when bindAddress is 0.0.0.0. Empty = auto. */
    contactAddress: string;
    registrarHost: string;
    registrarPort: number;
    /** REGISTER Expires, seconds. */
    expiresSec: number;
    /** Refresh interval, seconds (default 30). */
    refreshSec: number;
    displayName: string;
    userAgent: string;
    regDevName: string;
    regDevSerial: string;
    regDevMac: string;
}

export const DEFAULT_INDOOR_NUMBER = '10010110001';
export const DEFAULT_BIND_PORT = 5061;
export const DEFAULT_REGISTRAR_PORT = 5065;
export const DEFAULT_EXPIRES_SEC = 600;
export const DEFAULT_REFRESH_SEC = 30;
export const DEFAULT_DISPLAY_NAME = 'Scrypted';
export const DEFAULT_USER_AGENT = 'eXosip/3.6.0';
export const DEFAULT_REG_DEV_NAME = 'Scrypted';
export const DEFAULT_REG_DEV_SERIAL = 'Q12345678';
export const DEFAULT_REG_DEV_MAC = '00:0c:29:12:12:12';

export type RegisterState = 'idle' | 'registering' | 'authenticating' | 'registered' | 'unregistered' | 'failed';

export type IndoorCallState = 'idle' | 'ring' | 'onCall';

export type SipTransport = {
    send(raw: string, host: string, port: number): void;
};

export interface SipLogger {
    info(message: string): void;
    warn(message: string): void;
    debug?(message: string): void;
}
