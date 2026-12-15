import { net, safeStorage } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getListenBrainzAccount, setListenBrainzAccount } from "../src/config";
import * as lb from "../src/integrations/listenbrainz";
import { PlaybackState } from "../src/player";
import { FakePlayer } from "./mocks/player";
import { quit } from "./mocks/appLifecycle";

const fetch = vi.mocked(net.fetch);
const server = "https://audioscrobbler.rocksky.app";
const song = {
  artistName: "Artist",
  name: "Song",
  albumName: "Album",
  durationInMillis: 60000,
};
let player: FakePlayer;

function start() {
  player = new FakePlayer();
  lb.init({ player, getMainWindow: () => null });
}

async function connect(url = server) {
  fetch.mockResolvedValueOnce(
    Response.json({ valid: true, user_name: "listener" }),
  );
  lb.connect(url, "test-key");
  await vi.advanceTimersByTimeAsync(0);
  expect(lb.state().enabled).toBe(true);
}

async function play(name = song.name) {
  player.emitNowPlaying({ ...song, name });
  player.emitPlaybackState(PlaybackState.Playing);
  player.setPositionUs(30000000);
  await vi.advanceTimersByTimeAsync(30000);
}

function submissions() {
  return fetch.mock.calls.flatMap(([, init]) =>
    typeof init?.body === "string" ? [JSON.parse(init.body)] : [],
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  setListenBrainzAccount(null);
  fetch
    .mockReset()
    .mockImplementation(async () => Response.json({ status: "ok" }));
  start();
});

afterEach(() => {
  quit();
  vi.useRealTimers();
});

describe("ListenBrainz", () => {
  it("stays off until connected and rejects unsafe server or token values", async () => {
    await play();
    for (const url of [
      "http://example.org",
      "https://u:p@example.org",
      "https://a?x=y",
      "https://a#x",
      "file:///tmp",
    ]) {
      expect(lb.validConnection(url, "token")).toBe(false);
    }
    expect(lb.validConnection(server, "a\rb")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ valid: false }, { valid: true }, { valid: true, user_name: "" }])(
    "rejects a 200 without a validated identity: %j",
    async (body) => {
      fetch.mockResolvedValueOnce(Response.json(body));
      lb.connect(server, "test-key");
      await vi.advanceTimersByTimeAsync(0);
      expect(lb.state()).toMatchObject({ failed: true, connected: false });
      expect(getListenBrainzAccount()).toBeNull();
    },
  );

  it("refuses to connect without secure storage", async () => {
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValueOnce(
      false,
    );
    lb.connect(server, "test-key");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(lb.state()).toMatchObject({ failed: true, failureStage: "keyring" });
  });

  it("validates a custom base path and submits now-playing and one qualified listen", async () => {
    await connect(server + "/lb/");
    expect(JSON.stringify(lb.state())).not.toContain("test-key");
    expect(JSON.stringify(getListenBrainzAccount())).not.toContain("test-key");
    expect(fetch).toHaveBeenCalledWith(
      server + "/lb/1/validate-token",
      expect.objectContaining({
        redirect: "error",
        credentials: "omit",
        headers: expect.objectContaining({ Authorization: "Token test-key" }),
      }),
    );
    const timestamp = Math.floor(Date.now() / 1000);
    await play();
    const metadata = {
      artist_name: "Artist",
      track_name: "Song",
      release_name: "Album",
      additional_info: expect.objectContaining({ duration_ms: 60000 }),
    };
    expect(submissions()).toEqual([
      { listen_type: "playing_now", payload: [{ track_metadata: metadata }] },
      {
        listen_type: "single",
        payload: [{ listened_at: timestamp, track_metadata: metadata }],
      },
    ]);
    expect(fetch.mock.calls[2][0]).toBe(server + "/lb/1/submit-listens");
    expect(getListenBrainzAccount()?.pending).toEqual([]);
  });

  it("submits a radio song only after its clean boundary is confirmed", async () => {
    await connect();
    player.emitNowPlaying({
      name: "Station",
      playParams: { kind: "radioStation" },
    });
    player.emitPlaybackState(PlaybackState.Playing);
    const advance = () => {
      vi.advanceTimersByTime(1000);
      player.advancePositionMs(1000);
    };
    player.emitTimedMetadata({
      name: "Partial",
      artistName: "DJ",
      transition: "initial",
    });
    advance();
    player.emitTimedMetadata({
      name: "Complete",
      artistName: "DJ",
      transition: "clean",
    });
    for (let i = 0; i < 32; i++) advance();
    player.emitTimedMetadata({
      name: "Next",
      artistName: "DJ",
      transition: "clean",
    });
    expect(
      submissions().every((body) => body.listen_type === "playing_now"),
    ).toBe(true);
    advance();
    await vi.advanceTimersByTimeAsync(0);
    const singles = submissions().filter(
      (body) => body.listen_type === "single",
    );
    expect(singles).toHaveLength(1);
    expect(singles[0].payload[0].track_metadata.track_name).toBe("Complete");
  });

  it("keeps only the newest 50 plays and discards the old account's backlog", async () => {
    await connect();
    fetch.mockRejectedValue(new Error("offline"));
    for (let i = 0; i < 51; i++) await play(String(i));
    const pending = getListenBrainzAccount()?.pending;
    expect(pending).toHaveLength(50);
    expect(pending?.[0].track).toBe("1");
    lb.disconnect();
    fetch
      .mockClear()
      .mockImplementation(async () => Response.json({ status: "ok" }));
    await connect("https://api.listenbrainz.org");
    expect(getListenBrainzAccount()?.pending).toEqual([]);
    expect(submissions().some((body) => body.listen_type === "single")).toBe(
      false,
    );
  });

  it("persists offline plays across restart and drains one listen per request", async () => {
    await connect();
    fetch.mockRejectedValue(new Error("offline"));
    await play("First");
    await play("Second");
    expect(getListenBrainzAccount()?.pending).toHaveLength(2);
    quit();
    fetch
      .mockClear()
      .mockImplementation(async () => Response.json({ status: "ok" }));
    start();
    await vi.advanceTimersByTimeAsync(0);
    player.emitNowPlaying(song);
    player.emitPlaybackState(PlaybackState.Playing);
    await vi.advanceTimersByTimeAsync(0);
    const singles = submissions().filter(
      (body) => body.listen_type === "single",
    );
    expect(
      singles.map((body) => body.payload[0].track_metadata.track_name),
    ).toEqual(["First", "Second"]);
    expect(getListenBrainzAccount()?.pending).toEqual([]);
  });

  it("stops on revoked credentials, retaining the queue only until disconnect", async () => {
    await connect();
    fetch
      .mockResolvedValueOnce(Response.json({ status: "ok" }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    await play();
    expect(lb.state()).toMatchObject({ failed: true, enabled: false });
    expect(getListenBrainzAccount()?.pending).toHaveLength(1);
    fetch.mockClear();
    await play();
    expect(fetch).not.toHaveBeenCalled();
    lb.disconnect();
    expect(getListenBrainzAccount()).toBeNull();
  });

  it("ignores late responses from an old account and detaches on quit", async () => {
    await connect();
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    player.emitNowPlaying(song);
    player.emitPlaybackState(PlaybackState.Playing);
    lb.disconnect();
    await connect("https://api.listenbrainz.org");
    finish(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(lb.state().enabled).toBe(true);
    quit();
    fetch.mockClear();
    await play();
    expect(fetch).not.toHaveBeenCalled();
  });
});
