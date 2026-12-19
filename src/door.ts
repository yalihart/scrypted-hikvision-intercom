/**
 * Door relay control: the SDK first (NET_DVR_RemoteControl + NET_DVR_CONTROL_GATEWAY),
 * then the same ISAPI RemoteControl document through the SDK tunnel if the SDK call
 * is refused. pergolafabio's add-on uses the same fallback (doorbell.py:166).
 *
 * Only "open" (byCommand 1) is proven over the SDK by other projects. "close" uses
 * byCommand 0 from HCNetSDK.h and falls back to ISAPI if the station rejects it.
 */

import { GatewayCommand, type GatewayCommandValue } from './sdk/constants';
import { describeError, type Result } from './sdk/errors';
import {
    DEFAULT_DOOR_CAPABILITIES,
    parseIsapiReply,
    remoteControlDoorXml,
    type DoorCapabilities,
} from './isapi-tunnel';
import type { IsapiResponse } from './sdk/protocol';

export type DoorAction = 'open' | 'close';

/** Device I/O for door control. Door numbers are 1-based, as in ISAPI and the UI. */
export interface DoorIO {
    controlGateway(lockIndex: number, command: GatewayCommandValue): Promise<Result<void>>;
    isapiPut(path: string, body: string): Promise<Result<IsapiResponse>>;
    readCapabilities(): Promise<DoorCapabilities>;
    console: Pick<Console, 'info' | 'warn'>;
}

/** The ISAPI command for an action, honouring what the station says it supports. */
export function isapiDoorCommand(action: DoorAction, capabilities: DoorCapabilities): string {
    if (action === 'open') return 'open';
    // Stations without "close" use "resume" to return the relay to normal (locked).
    return capabilities.commands.includes('close') ? 'close' : 'resume';
}

/** Opens and closes door relays on one doorbell. */
export class DoorController {
    private capabilities: DoorCapabilities | undefined;

    constructor(private readonly io: DoorIO) {}

    /** Door numbers the station reports (cached after the first read). */
    async doors(): Promise<DoorCapabilities> {
        this.capabilities ??= await this.io.readCapabilities();
        return this.capabilities;
    }

    /** Runs one action on a door. Throws with a readable message if both paths fail. */
    async control(doorNo: number, action: DoorAction): Promise<void> {
        const command = action === 'open' ? GatewayCommand.Open : GatewayCommand.Close;
        const viaSdk = await this.io.controlGateway(doorNo - 1, command);
        if (viaSdk.ok) {
            this.io.console.info(`Door ${doorNo}: ${action} sent over the SDK`);
            return;
        }

        this.io.console.warn(`Door ${doorNo}: ${describeError(viaSdk.error)}; trying ISAPI over the SDK`);
        const capabilities = await this.doors().catch(() => DEFAULT_DOOR_CAPABILITIES);
        const isapiCommand = isapiDoorCommand(action, capabilities);
        const viaIsapi = await this.io.isapiPut(
            `/ISAPI/AccessControl/RemoteControl/door/${doorNo}`,
            remoteControlDoorXml(isapiCommand),
        );
        if (!viaIsapi.ok) throw new Error(`Door ${doorNo} ${action} failed: ${describeError(viaIsapi.error)}`);

        const status = parseIsapiReply(viaIsapi.value);
        if (status.statusCode !== undefined && status.statusCode !== 1) {
            throw new Error(
                `Door ${doorNo} ${action} refused: ${status.subStatusCode ?? status.statusString ?? status.statusCode}`,
            );
        }
        this.io.console.info(`Door ${doorNo}: ${isapiCommand} sent over ISAPI`);
    }
}
