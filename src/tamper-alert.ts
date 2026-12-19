/**
 * Tamper alert child device: turns on when the station reports tampering and stays
 * on until the user turns it off, so a short alarm is not missed.
 */

import { OnOff, Readme, ScryptedDeviceBase, ScryptedInterface } from '@scrypted/sdk';
import { readReadme } from './readme';

const ON_KEY = 'onoff';

export class HikvisionSdkTamperAlert extends ScryptedDeviceBase implements OnOff, Readme {
    static readonly deviceInterfaces = [ScryptedInterface.OnOff, ScryptedInterface.Readme];

    constructor(nativeId: string) {
        super(nativeId);
        this.on = this.storage.getItem(ON_KEY) === 'true';
    }

    async turnOn(): Promise<void> {
        this.on = true;
        this.storage.setItem(ON_KEY, 'true');
    }

    async turnOff(): Promise<void> {
        this.on = false;
        this.storage.setItem(ON_KEY, 'false');
    }

    async getReadmeMarkdown(): Promise<string> {
        return readReadme('ALERT_README.md');
    }
}
