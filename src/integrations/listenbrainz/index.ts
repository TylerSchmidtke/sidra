import { app, net, safeStorage } from "electron";
import log from "electron-log/main";
import {
  getListenBrainzAccount,
  setListenBrainzAccount,
  type ListenBrainzAccount,
  type PendingScrobble,
} from "../../config";
import type { IntegrationContext } from "../../player";
import { createTracker, type ActiveTrack } from "../scrobbling";

const logger = log.scope("listenbrainz");
const DEFAULT_SERVER = "https://api.listenbrainz.org";
interface Credentials {
  server: string;
  token: string;
  username: string;
}

let tracker: ReturnType<typeof createTracker> | undefined;
let account: ListenBrainzAccount | null = null;
let credentials: Credentials | null = null;
let controller = new AbortController();
let busy = false;
let failed = false;
let failureStage = "";
let draining: AbortSignal | undefined;
let changed: (() => void) | null = null;

export function setStateChangedCallback(callback: (() => void) | null): void {
  changed = callback;
}

export function state() {
  return {
    connected: !!account,
    enabled: !!credentials && !!account?.enabled,
    busy,
    failed,
    failureStage: failed ? failureStage : "",
    server: credentials?.server ?? DEFAULT_SERVER,
    username: credentials?.username ?? "",
  };
}

export function validConnection(server: unknown, token: unknown): boolean {
  if (
    typeof server !== "string" ||
    server.length > 2048 ||
    !/^https:\/\//i.test(server) ||
    /[?#\\\s]/.test(server)
  )
    return false;
  if (typeof token !== "string" || !/^[!-~]{1,4096}$/.test(token)) return false;
  try {
    const url = new URL(server);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

async function request(
  server: string,
  token: string,
  signal: AbortSignal,
  body?: string,
) {
  return net.fetch(
    `${server}/1/${body ? "submit-listens" : "validate-token"}`,
    {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Token ${token}`,
        "Content-Type": "application/json",
      },
      redirect: "error",
      credentials: "omit",
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    },
  );
}

// Keep the URL inside the encrypted value: editing config must never redirect a saved token.
async function authenticate(
  signal: AbortSignal,
  saved: ListenBrainzAccount | null,
  server: string,
  token: string,
): Promise<void> {
  busy = true;
  failed = false;
  let stage = "keyring";
  try {
    if (
      !(await safeStorage.isAsyncEncryptionAvailable()) ||
      (process.platform === "linux" &&
        ["basic_text", "unknown"].includes(
          safeStorage.getSelectedStorageBackend(),
        ))
    ) {
      throw new Error("Secure storage unavailable");
    }
    if (signal.aborted) return;
    let identity: Credentials;
    if (saved) {
      stage = "decrypt";
      const decrypted = await safeStorage.decryptStringAsync(
        Buffer.from(saved.credentials, "base64"),
      );
      identity = JSON.parse(decrypted.result);
      if (
        !validConnection(identity.server, identity.token) ||
        typeof identity.username !== "string"
      )
        throw new Error();
    } else {
      stage = "input";
      if (!validConnection(server, token)) throw new Error();
      server = new URL(server).href.replace(/\/+$/, "");
      stage = "network";
      const response = await request(server, token, signal);
      stage = "HTTP " + response.status;
      if (!response.ok) throw new Error();
      stage = "JSON";
      const result: { valid?: unknown; user_name?: unknown } =
        await response.json();
      stage = result?.valid === false ? "invalid-token" : "invalid-response";
      if (
        result?.valid !== true ||
        typeof result.user_name !== "string" ||
        !result.user_name.trim() ||
        result.user_name.includes(token) ||
        result.user_name.length > 256
      )
        throw new Error();
      identity = { server, token, username: result.user_name };
      stage = "encrypt";
      const encrypted = await safeStorage.encryptStringAsync(
        JSON.stringify(identity),
      );
      if (signal.aborted) return;
      const next = {
        credentials: encrypted.toString("base64"),
        enabled: true,
        pending: [],
      };
      stage = "save";
      setListenBrainzAccount(next);
      account = next;
    }
    if (signal.aborted) return;
    credentials = identity;
    if (account?.enabled) tracker?.enable();
  } catch {
    if (!signal.aborted) {
      failed = true;
      failureStage = stage;
      // Never log the token, URL, response body or exception.
      logger.warn("event=authentication status=failed stage=" + stage.replace(" ", "-"));
    }
  } finally {
    if (!signal.aborted) {
      busy = false;
      changed?.();
    }
  }
}

export function connect(server: string, token: string): void {
  if (!busy && !account)
    void authenticate(controller.signal, null, server, token);
}

function cancelRequests(): void {
  controller.abort();
  controller = new AbortController();
  busy = false;
}

export function setEnabled(enabled: boolean): void {
  if (!account || !credentials || enabled === account.enabled) return;
  const next = { ...account, enabled };
  setListenBrainzAccount(next);
  account = next;
  failed = false;
  if (enabled) tracker?.enable();
  else {
    cancelRequests();
    tracker?.disable();
  }
}

export function disconnect(): void {
  cancelRequests();
  tracker?.disconnect();
  credentials = account = null;
  failed = false;
  setListenBrainzAccount(null);
}

async function send(
  track: ActiveTrack | PendingScrobble,
  signal: AbortSignal,
): Promise<"ok" | "discard" | "retry"> {
  if (!credentials || signal.aborted) return "retry";
  const completed = "timestamp" in track;
  const duration = completed
    ? (track.durationSec ?? 0) * 1000
    : track.durationMs;
  const body = JSON.stringify({
    listen_type: completed ? "single" : "playing_now",
    payload: [
      {
        listened_at: completed ? track.timestamp : undefined,
        track_metadata: {
          artist_name: track.artist,
          track_name: track.track,
          release_name: track.album || undefined,
          additional_info: {
            submission_client: "Sidra",
            submission_client_version: app.getVersion(),
            duration_ms: duration > 0 ? duration : undefined,
          },
        },
      },
    ],
  });
  try {
    const response = await request(
      credentials.server,
      credentials.token,
      signal,
      body,
    );
    if (signal.aborted) return "retry";
    if (response.status === 401 || response.status === 403) {
      setEnabled(false);
      failureStage = "HTTP " + response.status;
      failed = true;
      changed?.();
      return "retry";
    }
    if ([400, 413, 422].includes(response.status)) return "discard";
    if (!response.ok) return "retry";
    const result: { status?: unknown; payload?: { ignored_listens?: number } } =
      await response.json();
    if (result.status !== "ok") return "retry";
    return completed && result.payload?.ignored_listens ? "discard" : "ok";
  } catch {
    return "retry";
  }
}

// A disk error must not escape a playback timer or reject a background drain.
// Continue with the bounded in-memory queue and try persisting on the next change.
function saveQueue(): void {
  try {
    setListenBrainzAccount(account);
  } catch {
    logger.warn("event=queue status=write-failed");
  }
}

// Some compatible servers process only payload[0]. Serialise singles, stopping on
// transient failures until another play or successful now-playing triggers a drain.
async function drain(signal: AbortSignal): Promise<void> {
  if (draining === signal || signal.aborted) return;
  draining = signal;
  try {
    while (account?.enabled && account.pending.length && !signal.aborted) {
      const entry = account.pending[0];
      const result = await send(entry, signal);
      if (signal.aborted || result === "retry") return;
      if (result === "discard") logger.warn("event=scrobble status=refused");
      // The cap may already have evicted this entry during the request.
      if (account.pending[0] === entry) {
        account.pending.shift();
        saveQueue();
      }
    }
  } finally {
    if (draining === signal) draining = undefined;
  }
}

export function init(ctx: IntegrationContext): void {
  tracker = createTracker(ctx, {
    session: () => (credentials && account?.enabled ? controller.signal : null),
    nowPlaying(track, signal) {
      void send(track, signal).then((result) => {
        if (result === "ok") void drain(signal);
      });
    },
    submit(entry, signal) {
      if (!account?.enabled) return;
      account.pending = [...account.pending, entry].slice(-50);
      saveQueue();
      void drain(signal);
    },
  });
  if (!busy && !credentials) {
    account = getListenBrainzAccount();
    if (account) void authenticate(controller.signal, account, "", "");
  }
  app.on("will-quit", () => {
    cancelRequests();
    credentials = account = null;
    tracker = undefined;
    changed = null;
  });
}
