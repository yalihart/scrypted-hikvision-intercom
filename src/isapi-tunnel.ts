/**
 * ISAPI over the SDK connection (NET_DVR_STDXMLConfig).
 *
 * Config reads that only exist as ISAPI documents (door capabilities, door
 * parameters, call status, device info) go through the SDK login instead of a
 * second HTTP client, so there is one connection and one set of credentials.
 * The parsers below only extract the flat fields we use; they are not a general
 * XML parser.
 */

import { fail, hostError, ok, type Result } from './sdk/errors';
import type { IsapiRequest, IsapiResponse } from './sdk/protocol';

/** Sends ISAPI requests for one device. */
export interface IsapiTransport {
    request(request: IsapiRequest): Promise<Result<IsapiResponse>>;
}

/** Fields of an ISAPI ResponseStatus document (XML or JSON). */
export interface IsapiStatus {
    statusCode?: number;
    statusString?: string;
    subStatusCode?: string;
    errorCode?: number;
    errorMsg?: string;
}

/** The text content of the first <tag>…</tag>, ignoring XML namespaces on the tag. */
export function xmlText(xml: string, tag: string): string | undefined {
    const match = xml.match(new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>([^<]*)</(?:\\w+:)?${tag}>`));
    return match?.[1]?.trim();
}

/** An attribute of the first <tag ...> element. */
export function xmlAttribute(xml: string, tag: string, attribute: string): string | undefined {
    const element = xml.match(new RegExp(`<(?:\\w+:)?${tag}\\s[^>]*>`))?.[0];
    return element?.match(new RegExp(`\\s${attribute}="([^"]*)"`))?.[1];
}

function toInt(value: string | undefined): number | undefined {
    return value !== undefined && /^-?\d+$/.test(value) ? parseInt(value, 10) : undefined;
}

/** Reads an ISAPI ResponseStatus from JSON or XML. Unknown fields stay undefined. */
export function parseIsapiStatus(body: string): IsapiStatus {
    if (!body) return {};
    try {
        const json = JSON.parse(body);
        const rs = json?.ResponseStatus ?? json;
        return {
            statusCode: typeof rs?.statusCode === 'number' ? rs.statusCode : undefined,
            statusString: typeof rs?.statusString === 'string' ? rs.statusString : undefined,
            subStatusCode: typeof rs?.subStatusCode === 'string' ? rs.subStatusCode : undefined,
            errorCode: typeof rs?.errorCode === 'number' ? rs.errorCode : undefined,
            errorMsg: typeof rs?.errorMsg === 'string' ? rs.errorMsg : undefined,
        };
    } catch {
        // Not JSON: read it as XML.
    }
    return {
        statusCode: toInt(xmlText(body, 'statusCode')),
        statusString: xmlText(body, 'statusString'),
        subStatusCode: xmlText(body, 'subStatusCode'),
        errorCode: toInt(xmlText(body, 'errorCode')),
        errorMsg: xmlText(body, 'errorMsg'),
    };
}

/** True when the document has no statusCode or reports statusCode 1 (OK). */
export function isapiStatusOk(status: IsapiStatus): boolean {
    return status.statusCode === undefined || status.statusCode === 1;
}

/**
 * Reads an ISAPI status document from a transport reply. The body is parsed
 * first: HTTP stores only a statusString (for example "Invalid Operation") in
 * `status`, while the SDK tunnel may put the ResponseStatus document there.
 */
export function parseIsapiReply(response: Pick<IsapiResponse, 'status' | 'body'>): IsapiStatus {
    const fromBody = parseIsapiStatus(response.body ?? '');
    if (fromBody.statusCode !== undefined) return fromBody;
    const fromStatus = parseIsapiStatus(response.status ?? '');
    if (fromStatus.statusCode !== undefined) return fromStatus;
    return { ...fromStatus, ...fromBody };
}

/** Door numbers and commands from /ISAPI/AccessControl/RemoteControl/door/capabilities. */
export interface DoorCapabilities {
    doorMin: number;
    doorMax: number;
    commands: string[];
}

/** Defaults when the station does not report capabilities: one door, the usual commands. */
export const DEFAULT_DOOR_CAPABILITIES: DoorCapabilities = {
    doorMin: 1,
    doorMax: 1,
    commands: ['open', 'close', 'alwaysOpen', 'alwaysClose'],
};

/** Parses XML_Cap_RemoteControlDoor (<doorNo min max>, <cmd opt="...">). */
export function parseDoorCapabilities(xml: string): DoorCapabilities {
    const min = toInt(xmlAttribute(xml, 'doorNo', 'min')) ?? DEFAULT_DOOR_CAPABILITIES.doorMin;
    const max = toInt(xmlAttribute(xml, 'doorNo', 'max')) ?? Math.max(min, DEFAULT_DOOR_CAPABILITIES.doorMax);
    const options = xmlAttribute(xml, 'cmd', 'opt');
    const commands = options
        ? options
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean)
        : DEFAULT_DOOR_CAPABILITIES.commands;
    return { doorMin: min, doorMax: max, commands };
}

/** Call state reported by /ISAPI/VideoIntercom/callStatus. 'unknown' means it could not be read. */
export type CallState = 'idle' | 'ring' | 'onCall' | 'unknown' | string;

/** Parses {"CallStatus":{"status":"ring"}}. */
export function parseCallStatus(body: string): CallState {
    try {
        const status = JSON.parse(body)?.CallStatus?.status;
        return typeof status === 'string' && status ? status : 'unknown';
    } catch {
        return 'unknown';
    }
}

/** Identity fields from /ISAPI/System/deviceInfo. */
export interface IsapiDeviceInfo {
    deviceName?: string;
    model?: string;
    serialNumber?: string;
    macAddress?: string;
    firmwareVersion?: string;
}

/** Parses the DeviceInfo XML document. */
export function parseDeviceInfo(xml: string): IsapiDeviceInfo {
    const firmware = [xmlText(xml, 'firmwareVersion'), xmlText(xml, 'firmwareReleasedDate')].filter(Boolean).join(' ');
    return {
        deviceName: xmlText(xml, 'deviceName'),
        model: xmlText(xml, 'model'),
        serialNumber: xmlText(xml, 'serialNumber'),
        macAddress: xmlText(xml, 'macAddress'),
        firmwareVersion: firmware || undefined,
    };
}

/** The request that reads the device clock (TimeInfo). */
export const DEVICE_TIME_REQUEST = { method: 'GET', path: '/ISAPI/System/time', timeoutMs: 3000 } as const;

/** TimeInfo.localTime, for example "2026-11-23T18:51:00+02:00", or undefined. */
export function parseLocalTime(xml: string): string | undefined {
    return xmlText(xml, 'localTime');
}

/** Builds the RemoteControlDoor body for PUT /ISAPI/AccessControl/RemoteControl/door/{n}. */
export function remoteControlDoorXml(command: string): string {
    return `<RemoteControlDoor><cmd>${command}</cmd></RemoteControlDoor>`;
}

/** Convenience wrapper: GET and PUT on top of a transport. */
export class IsapiTunnel {
    constructor(private readonly transport: IsapiTransport) {}

    /** GET a document. timeoutMs bounds how long the SDK worker may block (default 5 s). */
    get(path: string, timeoutMs?: number): Promise<Result<IsapiResponse>> {
        return this.transport.request(timeoutMs ? { method: 'GET', path, timeoutMs } : { method: 'GET', path });
    }

    /** PUT a document. */
    put(
        path: string,
        body: string,
        options: { contentType?: string; timeoutMs?: number } = {},
    ): Promise<Result<IsapiResponse>> {
        return this.transport.request({
            method: 'PUT',
            path,
            body,
            contentType: options.contentType,
            timeoutMs: options.timeoutMs,
        });
    }

    /** PUT /ISAPI/VideoIntercom/callSignal?format=json with cmdType hangUp/reject/cancel/answer. */
    async callSignal(cmdType: string, timeoutMs?: number): Promise<Result<void>> {
        const response = await this.put(
            '/ISAPI/VideoIntercom/callSignal?format=json',
            JSON.stringify({ CallSignal: { cmdType } }),
            { contentType: 'application/json', timeoutMs },
        );
        if (!response.ok) return response;
        const status = parseIsapiReply(response.value);
        if (!isapiStatusOk(status)) {
            const detail = status.subStatusCode ?? status.statusString ?? String(status.statusCode);
            return fail(hostError('ISAPI callSignal', detail));
        }
        return ok(undefined);
    }

    /** Reads the call state; 'unknown' if the read fails. */
    async callStatus(timeoutMs?: number): Promise<CallState> {
        const response = await this.get('/ISAPI/VideoIntercom/callStatus?format=json', timeoutMs);
        return response.ok ? parseCallStatus(response.value.body) : 'unknown';
    }

    /** Reads door capabilities, or the defaults if the station does not answer. */
    async doorCapabilities(): Promise<DoorCapabilities> {
        const response = await this.get('/ISAPI/AccessControl/RemoteControl/door/capabilities');
        return response.ok ? parseDoorCapabilities(response.value.body) : DEFAULT_DOOR_CAPABILITIES;
    }

    /** Reads /ISAPI/System/deviceInfo. */
    async deviceInfo(): Promise<Result<IsapiDeviceInfo>> {
        const response = await this.get('/ISAPI/System/deviceInfo');
        return response.ok ? { ok: true, value: parseDeviceInfo(response.value.body) } : response;
    }
}
