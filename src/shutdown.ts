/**
 * Orderly plugin shutdown: release every doorbell (stop talk, disarm, log out), then close
 * the SDK host, which logs out anything left and runs NET_DVR_Cleanup in the worker.
 */

/**
 * Time allowed for shutdown on SIGTERM. Scrypted closes the plugin's RPC, sends SIGTERM and
 * then SIGKILL about 1 s later (child-process-worker.ts, plugin-host.ts), so shutdown must
 * finish, and the process exit, well inside that second.
 */
export const SIGTERM_SHUTDOWN_MS = 800;

/** Anything that can be released, such as a doorbell. */
export interface Releasable {
    release(): Promise<void>;
}

/** The part of the SDK host that shutdown needs. */
export interface Closable {
    close(): Promise<void>;
}

/**
 * Releases the devices, then closes the host. Never throws; failures are logged. Resolves
 * after at most deadlineMs so a stuck SDK cannot hold up a plugin restart.
 */
export async function shutdownPlugin(
    devices: Iterable<Releasable>,
    host: Closable | undefined,
    console: Pick<Console, 'warn'>,
    deadlineMs = 4000,
): Promise<void> {
    const work = (async () => {
        await Promise.all(
            [...devices].map((device) =>
                device.release().catch((e) => console.warn(`Releasing a doorbell failed: ${String(e)}`)),
            ),
        );
        await host?.close().catch((e) => console.warn(`Closing the SDK failed: ${String(e)}`));
    })();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
            console.warn(`Shutdown did not finish within ${deadlineMs} ms; continuing anyway`);
            resolve();
        }, deadlineMs);
        timer.unref?.();
    });
    await Promise.race([work, deadline]);
    clearTimeout(timer);
}
