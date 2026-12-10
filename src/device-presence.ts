/**
 * Per-device E2E (ADR-0007) — put this machine's public key on its device
 * record, so other devices can wrap pushes and files for it.
 *
 * Senders only encrypt for devices whose record carries a `publicKey`, and
 * a local transfer (ADR-0013 decision 3) is only attempted to such a device.
 * The listener held a keypair from the start but never registered it, so
 * the Mac was neither an E2E recipient nor a local-transfer target.
 *
 * It goes over the WebSocket, not an HTTP write: the device-record route
 * (`PATCH /v1/devices/{deviceId}`) is behind the JWT authorizer and this
 * daemon holds an API key, so the socket — which already proves which
 * device is speaking, and which created the record at `$connect` — is the
 * write path. `lan-endpoint.ts` publishes the transfer endpoint on the same
 * message.
 *
 * Sent on every WebSocket open: `$connect` is what makes the record exist,
 * and a record that was recreated has lost its key. The server broadcasts
 * `device.publicKey.changed` only when the key actually differs, so an
 * unchanged re-registration is one quiet write. Senders seal for every listed
 * device that has a key, so a missing key means nothing can be read there. The
 * private half never leaves `~/.hwip/device-keys.json`.
 *
 * The same frame says what this build opens (`capabilities`): a sender seals
 * a file in chunks only for a device that lists `file-chunk-v1`, and one over
 * the relay's ceiling over LAN only to one that lists `lan-large-v1`; an app
 * offers `once` schedules and schedules into a session only to one that lists
 * `schedule-session-v1`, and a new session in a project only to one that
 * lists `session-start-v1`. In one frame
 * with the key, because a server from before `capabilities` answers a frame
 * that carries nothing else it knows with an error.
 *
 * `cliVersion` names this build, so the apps can ask for an update. It rides
 * the key frame: the server drops the stored version when a frame with a key
 * has none, which is how a rollback to an older build is forgotten.
 */
import { VERSION } from './config.js';
import { FILE_CHUNK_CAPABILITY } from './file-crypto.js';
import { LAN_LARGE_CAPABILITY } from './lan-receiver.js';
import { SCHEDULE_SESSION_CAPABILITY } from './schedule.js';

/**
 * This build reads `fresh` on a resume request (`listener.ts` `handleSessionResumeRequest`): the phone may start a new
 * session in a recorded session's project. An older listener would resume the recorded conversation instead, so the apps
 * offer it only to a computer that lists this.
 */
export const SESSION_START_CAPABILITY = 'session-start-v1';
/** A fresh start that names agent kind `shell` opens the project's `hwip sh` Terminal (listener `startShellBeside`). */
export const SESSION_SHELL_CAPABILITY = 'session-shell-v1';

/** The one message both halves of presence ride; the server answers
 *  `listener.presence.ack` or `listener.presence.error`. */
export const LISTENER_PRESENCE = 'listener.presence';

export interface DeviceKeyRegistrationDeps {
    log: (msg: string) => void;
    /** Send one frame on the live socket; false when there is none. */
    send: (msg: object) => boolean;
    /** Load-or-create the keypair; resolves the Base64 SPKI public key. */
    publicKey: () => Promise<string>;
}

export interface DeviceKeyRegistration {
    /** Call on every WebSocket open. Never throws; resolves true once the
     *  frame went out. A failure waits for the next open. */
    onOpen: () => Promise<boolean>;
}

export const createDeviceKeyRegistration = (deps: DeviceKeyRegistrationDeps): DeviceKeyRegistration => {
    // Two opens in quick succession (a flapping socket) share one load. A
    // record recreated inside that window waits for the open after — accepted.
    let inFlight: Promise<boolean> | null = null;

    const register = async (): Promise<boolean> => {
        try {
            const publicKey = await deps.publicKey();
            const sent = deps.send({ type: LISTENER_PRESENCE, data: { publicKey, cliVersion: VERSION, capabilities: [FILE_CHUNK_CAPABILITY, LAN_LARGE_CAPABILITY, SCHEDULE_SESSION_CAPABILITY, SESSION_START_CAPABILITY, SESSION_SHELL_CAPABILITY] } });
            if (!sent) deps.log('device key: not registered — no connection right now, retried at the next open');
            return sent;
        } catch (err) {
            deps.log(`device key: registration failed — ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    };

    return {
        onOpen: () => {
            inFlight ??= register().finally(() => { inFlight = null; });
            return inFlight;
        },
    };
};
