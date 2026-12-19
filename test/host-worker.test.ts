import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SdkWorker } from '../src/sdk/host-worker';

/** A fake HCNetSDK and koffi that record every call in order. */
function fakeSdk() {
    const calls: string[] = [];
    const fn = (name: string, value: number) => {
        const f = (...args: unknown[]) => {
            calls.push(`${name}(${args.filter((a) => typeof a === 'number').join(',')})`);
            return value;
        };
        // koffi's .async(...args, callback) runs the call on the pool thread.
        f.async = (...args: unknown[]) => {
            const done = args.pop() as (error: unknown, value: number) => void;
            f(...args);
            done(null, value);
        };
        return f;
    };
    const sdk = new Proxy(
        {},
        {
            get: (cache: Record<string, unknown>, name: string) =>
                (cache[name] ??= fn(name, name === 'Login_V40' ? 7 : name === 'SetupAlarmChan_V41' ? 3 : 1)),
        },
    );
    let next = 0;
    const koffi = {
        register: () => ({ id: ++next }),
        unregister: (callback: { id: number }) => calls.push(`unregister(${callback.id})`),
        decode: () => 0,
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const worker = new SdkWorker(koffi as any, sdk as any, { message: 'm', exception: 'e' } as any);
    return { worker, calls };
}

test('N2: shutdown disarms, logs out and runs NET_DVR_Cleanup before freeing the koffi callbacks', async () => {
    const { worker, calls } = fakeSdk();
    assert.equal(worker.initialise({ sdkDir: '/sdk', koffiPath: '/koffi' }).ok, true);
    assert.equal(worker.login({ address: '192.0.2.10', port: 8000, username: 'u', password: 'p' }).ok, true);
    assert.equal(worker.armAlarms(7).ok, true);
    calls.length = 0;
    await worker.shutdown();
    assert.deepEqual(calls, [
        'CloseAlarmChan_V30(3)',
        'Logout(7)',
        'SetDVRMessageCallBack_V31()',
        'SetExceptionCallBack_V30(0)',
        'Cleanup()',
        'unregister(1)',
        'unregister(2)',
    ]);
});

test('N2: handles already closed by the plugin are not closed twice at shutdown', async () => {
    const { worker, calls } = fakeSdk();
    worker.initialise({ sdkDir: '/sdk', koffiPath: '/koffi' });
    worker.login({ address: '192.0.2.10', port: 8000, username: 'u', password: 'p' });
    worker.armAlarms(7);
    await worker.disarmAlarms(3);
    await worker.logout(7);
    calls.length = 0;
    await worker.shutdown();
    assert.deepEqual(calls.slice(0, 1), ['SetDVRMessageCallBack_V31()']);
});
