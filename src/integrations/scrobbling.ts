import { app } from "electron";
import {
  PlaybackState,
  type IntegrationContext,
  type NowPlayingPayload,
  type PlaybackStatePayload,
  type TimedMetadataPayload,
} from "../player";
import type { PendingScrobble } from "../config";

// Last.fm scrobbling rules: a track must be longer than 30 seconds and must have
// played for at least half its duration, or 4 minutes, whichever comes first.
const MIN_TRACK_LENGTH_MS = 30_000;
const SCROBBLE_CAP_MS = 240_000;

// The renderer reports the playhead after the wall-clock scrobble timer fires,
// so a valid play can appear slightly short of the threshold. Allow for that
// reporting delay before refusing a scrobble.
const POSITION_TOLERANCE_MS = 2000;

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Returns the required play time in milliseconds, or null for tracks of 30 seconds or less.
 * A non-positive duration is unknown and uses the four-minute fallback.
 */
export function scrobbleThresholdMs(durationMs: number): number | null {
  if (durationMs > 0 && durationMs <= MIN_TRACK_LENGTH_MS) return null;
  if (durationMs <= 0) return SCROBBLE_CAP_MS;
  return Math.min(durationMs / 2, SCROBBLE_CAP_MS);
}

export interface ActiveTrack {
  artist: string;
  track: string;
  album: string | null;
  durationMs: number;
}

interface Destination<Session> {
  session(): Session | null;
  nowPlaying(track: ActiveTrack, session: Session): void;
  submit(entry: PendingScrobble, session: Session): void;
}

/** Each destination owns its own timers, opt-in time and pending radio boundary. */
export function createTracker<Session>(
  ctx: IntegrationContext,
  destination: Destination<Session>,
) {
  let artist: string | null = null;
  let track: string | null = null;
  let album: string | null = null;
  let durationMs = 0;
  let trackStartUnix = 0;
  let accumulatedMs = 0;
  let lastResumeAt: number | null = null;
  let scrobbled = false;
  let positionReported = false;
  let isRadioSong = false;
  let radioObservedFromStart = false;
  let radioPositionAdvanced = false;
  let lastRadioAdvanceAt: number | null = null;
  let radioSeekPending = false;
  let lastPositionUs: number | null = null;
  let lastPositionAt: number | null = null;
  let scrobbleTimer: ReturnType<typeof setTimeout> | null = null;
  let previousState = 0;

  interface RadioBoundaryTrack extends ActiveTrack {
    session: Session;
    timestamp: number;
  }
  let pendingRadioBoundary: RadioBoundaryTrack | null | undefined;

  function clearScrobbleTimer(): void {
    if (scrobbleTimer) {
      clearTimeout(scrobbleTimer);
      scrobbleTimer = null;
    }
  }

  /**
   * Adds elapsed time since resume for normal tracks before a pause or disable.
   * Radio time comes from position advances, so wall time never increases its total.
   */
  function foldPlayTime(): void {
    if (lastResumeAt === null) return;
    if (isRadioSong) {
      lastResumeAt = null;
      return;
    }
    accumulatedMs += Date.now() - lastResumeAt;
    lastResumeAt = null;
  }

  function active() {
    const session = destination.session();
    if (session === null || !artist || !track) return null;
    return { session, artist, track, album, durationMs };
  }

  /**
   * Requires live playback and position evidence before a timer can submit a play.
   * Normal tracks need a position report for this track, excluding cached positions from the previous item.
   * Their threshold uses absolute position, because repeat-one can arm before the new loop's first position report.
   * Radio instead requires recent continuous advances and enough accumulated play time, never the station's absolute playhead or stalled wall time.
   */
  function playbackReachedThreshold(): boolean {
    const snapshot = ctx.player.playbackSnapshot();
    if (!snapshot?.isPlaying) return false;
    const threshold = scrobbleThresholdMs(durationMs);
    if (threshold === null) return false;
    if (isRadioSong) {
      return (
        radioPositionAdvanced &&
        lastRadioAdvanceAt !== null &&
        Date.now() - lastRadioAdvanceAt <= POSITION_TOLERANCE_MS &&
        accumulatedMs >= threshold
      );
    }
    if (!positionReported) return false;
    return snapshot.positionUs / 1000 + POSITION_TOLERANCE_MS >= threshold;
  }

  /**
   * Submits the current track as a play. Reached from the armed timer and from
   * `armScrobbleTimer()` when the threshold is already behind the playhead.
   */
  function doScrobble(): void {
    clearScrobbleTimer();
    if (scrobbled) return;
    const current = active();
    if (!current) return;
    if (!playbackReachedThreshold()) return;
    scrobbled = true;

    // The queued entry and the live request are built from one object so the play
    // that goes on the queue cannot drift from the play that was submitted.
    const entry: PendingScrobble = {
      artist: current.artist,
      track: current.track,
      timestamp: trackStartUnix,
    };
    if (current.album) entry.album = current.album;
    if (current.durationMs > 0)
      entry.durationSec = Math.round(current.durationMs / 1000);
    if (isRadioSong) entry.chosenByUser = 0;

    // Keep `scrobbled` set after submission to prevent resubmission on resume.
    destination.submit(entry, current.session);
  }

  /**
   * Waits out the play time the track still owes before it can be scrobbled.
   * `accumulatedMs` already holds the time banked before the last pause, so a
   * resume waits only for the remainder, and a threshold met while paused
   * submits at once rather than waiting a second time.
   */
  function armScrobbleTimer(): void {
    clearScrobbleTimer();
    if (
      scrobbled ||
      !active() ||
      (isRadioSong && pendingRadioBoundary !== undefined)
    )
      return;
    const threshold = scrobbleThresholdMs(durationMs);
    if (threshold === null) return;
    const remaining = threshold - accumulatedMs;
    if (remaining <= 0) {
      doScrobble();
      return;
    }
    scrobbleTimer = setTimeout(doScrobble, remaining);
  }

  function radioBoundaryTrack(): RadioBoundaryTrack | null {
    foldPlayTime();
    const current = active();
    if (
      !current ||
      !isRadioSong ||
      !radioObservedFromStart ||
      !radioPositionAdvanced ||
      scrobbled ||
      accumulatedMs <= MIN_TRACK_LENGTH_MS ||
      trackStartUnix === 0
    ) {
      return null;
    }
    return {
      ...current,
      timestamp: trackStartUnix,
    };
  }

  function adoptRadioTrack(payload: TimedMetadataPayload): void {
    const cleanBoundary = payload.transition === "clean" && !radioSeekPending;
    const observedAtMs = payload.observedAtMs ?? Date.now();
    if (cleanBoundary && isRadioSong) {
      accumulatedMs = Math.max(
        0,
        accumulatedMs - Math.max(0, Date.now() - observedAtMs),
      );
    }
    const outgoing = cleanBoundary ? radioBoundaryTrack() : null;
    const observedFromStart = cleanBoundary;

    resetTrack(payload);
    isRadioSong = true;
    radioObservedFromStart = observedFromStart;
    pendingRadioBoundary = cleanBoundary ? outgoing : undefined;
    radioSeekPending = false;

    if (ctx.player.playbackSnapshot().isPlaying) {
      markPlaybackStarted();
      if (trackStartUnix !== 0)
        trackStartUnix = Math.floor(observedAtMs / 1000);
    }
  }

  function invalidateRadioContinuity(): void {
    if (!isRadioSong && pendingRadioBoundary === undefined) return;
    pendingRadioBoundary = undefined;
    radioObservedFromStart = false;
    radioPositionAdvanced = false;
    lastRadioAdvanceAt = null;
    accumulatedMs = 0;
    trackStartUnix = 0;
    lastResumeAt = null;
    clearScrobbleTimer();
    if (ctx.player.playbackSnapshot().isPlaying && active()) {
      trackStartUnix = nowUnix();
      lastResumeAt = Date.now();
      armScrobbleTimer();
    }
  }

  function confirmRadioBoundary(): void {
    if (pendingRadioBoundary === undefined) return;
    const session = destination.session();
    if (session === null) return;
    const outgoing = pendingRadioBoundary;
    pendingRadioBoundary = undefined;
    if (outgoing && outgoing.session === session) {
      const entry: PendingScrobble = {
        artist: outgoing.artist,
        track: outgoing.track,
        timestamp: outgoing.timestamp,
        chosenByUser: 0,
      };
      if (outgoing.album) entry.album = outgoing.album;
      destination.submit(entry, outgoing.session);
    }
    armScrobbleTimer();
  }

  /**
   * Adopts a new track and clears every counter the previous one left behind.
   * `positionReported` goes with them, so the playhead cannot be trusted again
   * until the player reports a position for this track: see
   * `playbackReachedThreshold()`.
   */
  function resetTrack(payload: NowPlayingPayload | null): void {
    clearScrobbleTimer();
    artist = payload?.artistName ?? null;
    track = payload?.name ?? null;
    album = payload?.albumName ?? null;
    durationMs = payload?.durationInMillis ?? 0;
    trackStartUnix = 0;
    accumulatedMs = 0;
    lastResumeAt = null;
    scrobbled = false;
    positionReported = false;
    isRadioSong = false;
    radioObservedFromStart = false;
    radioPositionAdvanced = false;
    lastRadioAdvanceAt = null;
    pendingRadioBoundary = undefined;
  }

  /**
   * Marks the moment the current track actually starts or resumes playing.
   * `trackStartUnix` is captured on the first real play transition rather than at
   * metadata change, so the scrobble timestamp reflects when playback began even
   * when a track is selected while paused and played later.
   */
  function markPlaybackStarted(): void {
    const current = active();
    if (!current) return;
    if (trackStartUnix === 0) trackStartUnix = nowUnix();
    lastResumeAt = Date.now();
    destination.nowPlaying(current, current.session);
    armScrobbleTimer();
  }

  /**
   * Starts scrobbling for playback that is already under way, so turning the
   * feature on mid-track counts that track rather than waiting for the next one.
   */
  function enable(): void {
    if (isRadioSong) radioObservedFromStart = false;
    if (ctx.player.playbackSnapshot().isPlaying) {
      markPlaybackStarted();
    }
  }

  /**
   * Stops scrobbling but keeps the track state. The play time banked so far is
   * folded first, so turning the feature back on mid-track resumes the count
   * instead of starting it over.
   */
  function disable(): void {
    clearScrobbleTimer();
    foldPlayTime();
  }

  // Forget time earned by the previous account but retain the current metadata.
  function disconnect(): void {
    disable();
    trackStartUnix = accumulatedMs = 0;
    positionReported = scrobbled = false;
    pendingRadioBoundary = undefined;
    radioObservedFromStart = radioPositionAdvanced = false;
    lastRadioAdvanceAt = null;
  }

  const onNowPlayingItemDidChange = (
    payload: NowPlayingPayload | null,
  ): void => {
    resetTrack(payload?.playParams?.kind === "radioStation" ? null : payload);
    lastPositionUs = null;
    lastPositionAt = null;
    radioSeekPending = false;
    if (ctx.player.playbackSnapshot().isPlaying) {
      markPlaybackStarted();
    }
  };

  const onTimedMetadataDidChange = (payload: TimedMetadataPayload): void => {
    adoptRadioTrack(payload);
  };

  const onPlaybackStateDidChange = (payload: PlaybackStatePayload): void => {
    const wasPlaying = previousState === PlaybackState.Playing;
    const nowPlaying = payload?.state === PlaybackState.Playing;
    previousState = payload?.state ?? 0;

    if (payload?.state === PlaybackState.Seeking) {
      invalidateRadioContinuity();
      radioSeekPending = true;
      lastPositionUs = null;
      lastPositionAt = null;
    }

    if (nowPlaying && !wasPlaying) {
      markPlaybackStarted();
    } else if (!nowPlaying && wasPlaying) {
      foldPlayTime();
      clearScrobbleTimer();
      if (payload?.state !== PlaybackState.Seeking) {
        lastPositionUs = null;
        lastPositionAt = null;
      }
    }
  };

  // Normal tracks mark the playhead as current. Radio counts continuous advances
  // and confirms song boundaries here, since wall time cannot prove stream playback.
  const onPlaybackTimeDidChange = (positionUs: number): void => {
    positionReported = true;
    const now = Date.now();
    if (isRadioSong && lastPositionUs !== null && lastPositionAt !== null) {
      const advanceUs = positionUs - lastPositionUs;
      const reportGapMs = now - lastPositionAt;
      const maximumAdvanceUs = (reportGapMs + POSITION_TOLERANCE_MS) * 1000;
      if (
        reportGapMs > POSITION_TOLERANCE_MS ||
        advanceUs < 0 ||
        advanceUs > maximumAdvanceUs
      ) {
        invalidateRadioContinuity();
        radioSeekPending = true;
      } else if (advanceUs > 0 && ctx.player.playbackSnapshot().isPlaying) {
        if (lastResumeAt !== null) {
          accumulatedMs += advanceUs / 1000;
        }
        radioPositionAdvanced = true;
        lastRadioAdvanceAt = now;
        confirmRadioBoundary();
        if (
          pendingRadioBoundary === undefined &&
          !scrobbleTimer &&
          playbackReachedThreshold()
        ) {
          doScrobble();
        }
      }
    }
    lastPositionUs = positionUs;
    lastPositionAt = now;
  };

  ctx.player.on("nowPlayingItemDidChange", onNowPlayingItemDidChange);
  ctx.player.on("timedMetadataDidChange", onTimedMetadataDidChange);
  ctx.player.on("playbackStateDidChange", onPlaybackStateDidChange);
  ctx.player.on("playbackTimeDidChange", onPlaybackTimeDidChange);

  app.on("will-quit", () => {
    clearScrobbleTimer();
    ctx.player.removeListener(
      "nowPlayingItemDidChange",
      onNowPlayingItemDidChange,
    );
    ctx.player.removeListener(
      "timedMetadataDidChange",
      onTimedMetadataDidChange,
    );
    ctx.player.removeListener(
      "playbackStateDidChange",
      onPlaybackStateDidChange,
    );
    ctx.player.removeListener("playbackTimeDidChange", onPlaybackTimeDidChange);
    resetTrack(null);
    previousState = 0;
    lastPositionUs = null;
    lastPositionAt = null;
    radioSeekPending = false;
  });
  return { enable, disable, disconnect };
}
