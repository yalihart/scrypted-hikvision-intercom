/**
 * Phase 2 hook: a virtual ISAPI server can sit beside the local JSON API and
 * the indoor SIP UA. This file is the interface only; no listener is started.
 */

import type { IndoorCallState } from './sip/types';

export type { IndoorCallState };

/**
 * The indoor SIP UA (and later the virtual ISAPI server) share this surface:
 * callStatus is idle / ring / onCall, and callSignal maps to answer / hangup / reject.
 */
export interface IndoorCallSurface {
    readonly callState: IndoorCallState;
    onCallStateChange(listener: (state: IndoorCallState) => void): () => void;
    answer(): Promise<void>;
    hangup(): Promise<void>;
    reject(): Promise<void>;
}

/** Options a later virtual ISAPI HTTP listener will take. Not used in phase 1. */
export interface VirtualIsapiServerOptions {
    bindAddress: string;
    bindPort: number;
    username: string;
    password: string;
    surface: IndoorCallSurface;
}

/**
 * Reserved for phase 2. Calling it throws so a premature start cannot bind a
 * port or accept doorbell-like ISAPI clients.
 */
export function createVirtualIsapiServer(_options: VirtualIsapiServerOptions): never {
    throw new Error('The virtual ISAPI server is phase 2 and is not implemented yet');
}
