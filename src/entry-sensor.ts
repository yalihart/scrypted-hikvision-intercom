/** Door contact child device: on while the door is open. */

import { BinarySensor, Readme, ScryptedDeviceBase, ScryptedInterface } from '@scrypted/sdk';
import { readReadme } from './readme';

export class HikvisionSdkEntrySensor extends ScryptedDeviceBase implements BinarySensor, Readme {
    static readonly deviceInterfaces = [ScryptedInterface.BinarySensor, ScryptedInterface.Readme];

    constructor(
        nativeId: string,
        readonly doorNo: number,
    ) {
        super(nativeId);
        this.binaryState ??= false;
    }

    /** Updates the contact state from a door event. */
    setOpen(open: boolean): void {
        this.binaryState = open;
    }

    async getReadmeMarkdown(): Promise<string> {
        return readReadme('ENTRY_SENSOR_README.md');
    }
}
