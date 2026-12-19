import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import GoogleCast, { PlayServicesState, type CastSession } from 'react-native-google-cast';
import * as Notifications from 'expo-notifications';
import type { PlayerSource } from './usePurePlayer';

const CAST_CHANNEL_ID = 'pureplayer_cast';
const CAST_NOTIF_ID = 'pureplayer_active_cast';

function getContentType(source: PlayerSource): string {
  const path = source.uri.split(/[?#]/, 1)[0].toLowerCase();
  if (source.format === 'hls' || (source.format !== 'dash' && path.endsWith('.m3u8'))) return 'application/x-mpegURL';
  if (source.format === 'dash' || path.endsWith('.mpd')) return 'application/dash+xml';
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.mkv')) return 'video/x-matroska';
  return 'video/mp4';
}

function langMatches(trackLang: string | undefined, targetLang: string | null | undefined): boolean {
  if (!trackLang || !targetLang) return false;
  const a = trackLang.toLowerCase().split(/[-_]/)[0];
  const b = targetLang.toLowerCase().split(/[-_]/)[0];
  return a === b || a.startsWith(b.slice(0, 2)) || b.startsWith(a.slice(0, 2));
}

async function syncTracksOnReceiver(
  session: CastSession,
  audioLang: string | null | undefined,
  subtitleLang: string | null | undefined,
) {
  if (!audioLang && !subtitleLang) return;
  try {
    const status = await session.client.getMediaStatus();
    if (!status || (status.playerState !== 'playing' && status.playerState !== 'paused')) return;
    const tracks = (status.mediaInfo?.mediaTracks ?? []) as {
      id: number;
      type?: string;
      language?: string;
    }[];
    if (tracks.length === 0) return;

    const currentActiveIds = new Set<number>(status.activeTrackIds ?? []);
    const activeIds: number[] = [];

    // Preserve active video track (or first video track) so Cast never drops video
    const videoTracks = tracks.filter((t) => t.type === 'video');
    const activeVideo = videoTracks.find((t) => currentActiveIds.has(t.id)) ?? videoTracks[0];
    if (activeVideo) activeIds.push(activeVideo.id);

    // Always keep an audio track active (matched language, else currently active, else first audio track)
    const audioTracks = tracks.filter((t) => t.type === 'audio');
    if (audioTracks.length > 0) {
      const audioMatch = audioLang
        ? audioTracks.find((t) => langMatches(t.language, audioLang))
        : undefined;
      const activeAudio =
        audioMatch ??
        audioTracks.find((t) => currentActiveIds.has(t.id)) ??
        audioTracks[0];
      if (activeAudio) activeIds.push(activeAudio.id);
    }

    if (subtitleLang) {
      const subMatch = tracks.find((t) => t.type === 'text' && langMatches(t.language, subtitleLang));
      if (subMatch) activeIds.push(subMatch.id);
    }

    if (activeIds.length > 0) {
      await session.client.setActiveTrackIds(activeIds);
    }
  } catch {
    // Receiver may not expose separate mediaTracks for single-track streams
  }
}

export function usePlaybackCast(
  enabled: boolean,
  source: PlayerSource,
  getPosition: () => number,
  pauseLocal: () => void,
  title?: string,
  subtitle?: string,
  audioLanguage?: string | null,
  subtitleLanguage?: string | null,
) {
  const [available, setAvailable] = useState(false);
  const [session, setSession] = useState<CastSession | null>(null);
  const [casting, setCasting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const playback = useEffectEvent(() => ({
    startTime: getPosition(),
    title,
    subtitle,
    audioLanguage,
    subtitleLanguage,
  }));
  const pause = useEffectEvent(() => pauseLocal());
  const contentType = getContentType(source);
  const { uri } = source;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let sessionChanged = false;
    let unsubscribe: (() => void) | undefined;

    async function initialize() {
      if (await GoogleCast.getPlayServicesState() !== PlayServicesState.SUCCESS || !active) return;
      const manager = GoogleCast.getSessionManager();
      const update = (next: CastSession | null) => {
        sessionChanged = true;
        if (active) setSession((current) => current?.id === next?.id ? current : next);
      };
      const subscriptions = [
        manager.onSessionStarted(update),
        manager.onSessionResumed(update),
        manager.onSessionEnded(() => update(null)),
      ];
      unsubscribe = () => subscriptions.forEach((subscription) => subscription.remove());
      const current = await manager.getCurrentCastSession();
      if (!active) return;
      if (!sessionChanged) update(current);
      setAvailable(true);
    }

    void initialize().catch((cause: unknown) => console.warn('PurePlayer could not initialize Google Cast.', cause));
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [enabled]);

  // Listen for taps on PurePlayer's active-cast notification so tapping opens Cast expanded controls directly
  useEffect(() => {
    if (!enabled) return;
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response.notification.request.content.data as Record<string, unknown>;
      if (data?.action === 'open_cast_controls') {
        void GoogleCast.showExpandedControls().catch(() => {});
      }
    });
    return () => sub.remove();
  }, [enabled]);

  // Maintain silent Android notification while casting so tapping returns directly to Cast controls
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    if (!enabled || !casting) {
      void Notifications.dismissNotificationAsync(CAST_NOTIF_ID).catch(() => {});
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const perm = await Notifications.getPermissionsAsync();
        if (perm.status !== 'granted') {
          const req = await Notifications.requestPermissionsAsync();
          if (req.status !== 'granted') return;
        }
        await Notifications.setNotificationChannelAsync(CAST_CHANNEL_ID, {
          name: 'Active Cast',
          importance: 2,
          sound: null,
          enableVibrate: false,
          showBadge: false,
        });
        if (cancelled) return;
        await Notifications.scheduleNotificationAsync({
          identifier: CAST_NOTIF_ID,
          content: {
            title: title ? `Casting · ${title}` : 'Casting to TV',
            body: 'Tap to open Cast controls or stop casting',
            sound: false,
            data: { action: 'open_cast_controls' },
            sticky: true,
            autoDismiss: false,
            priority: Notifications.AndroidNotificationPriority.LOW,
          },
          trigger: { channelId: CAST_CHANNEL_ID },
        });
      } catch {}
    })();

    return () => {
      cancelled = true;
      void Notifications.dismissNotificationAsync(CAST_NOTIF_ID).catch(() => {});
    };
  }, [enabled, casting, title]);

  useEffect(() => {
    if (!enabled || !session) {
      Promise.resolve().then(() => {
        setCasting(false);
        setError(null);
      });
      return;
    }
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const { startTime, title: mediaTitle, subtitle: mediaSubtitle, audioLanguage: initAudio, subtitleLanguage: initSub } = playback();

    async function load() {
      setError(null);
      let castUrl = uri;
      if (uri.startsWith('file://')) {
        const mod = requireOptionalNativeModule<{
          purePlayerStartLocalServer?: (fileUri: string) => Promise<string>;
        }>('ExpoVideo');
        if (!mod?.purePlayerStartLocalServer) {
          throw new Error('Local Cast server unavailable. Rebuild Android app.');
        }
        castUrl = await mod.purePlayerStartLocalServer(uri);
        if (!active || !session) return;
      }

      const status = await session?.client.getMediaStatus();
      if (!active || !session) return;
      if (status?.mediaInfo?.contentUrl !== castUrl || status.playerState === 'idle') {
        await session.client.loadMedia({
          autoplay: true,
          startTime,
          mediaInfo: {
            contentUrl: castUrl,
            contentType,
            metadata: { type: 'generic', title: mediaTitle, subtitle: mediaSubtitle },
          },
        });
      }
      if (!active || !session) return;
      pause();
      setCasting(true);

      if (initAudio || initSub) {
        retryTimer = setTimeout(() => {
          if (active && session) {
            void syncTracksOnReceiver(session, initAudio, initSub);
          }
        }, 2500);
      }
    }

    void load().catch((cause: unknown) => {
      if (!active) return;
      console.warn('PurePlayer could not load media on the Cast receiver.', cause);
      setError('Could not cast this video. Check that the TV can open the stream URL.');
    });
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      if (uri.startsWith('file://')) {
        try {
          const mod = requireOptionalNativeModule<{
            purePlayerStopLocalServer?: () => Promise<void>;
          }>('ExpoVideo');
          void mod?.purePlayerStopLocalServer?.();
        } catch {}
      }
    };
  }, [enabled, session, uri, contentType]);

  // Sync audio & subtitle language changes to the active Cast receiver
  useEffect(() => {
    if (!enabled || !casting || !session) return;
    void syncTracksOnReceiver(session, audioLanguage, subtitleLanguage);
  }, [enabled, casting, session, audioLanguage, subtitleLanguage]);

  const openControls = useCallback(async () => {
    try {
      await GoogleCast.showExpandedControls();
    } catch (cause) {
      console.warn('PurePlayer could not open Cast controls.', cause);
      setError('Could not open Cast controls. Use the Cast button to manage your connection.');
    }
  }, []);

  const stopCasting = useCallback(async () => {
    try {
      await GoogleCast.getSessionManager().endCurrentSession(true);
      setCasting(false);
    } catch (cause) {
      console.warn('PurePlayer could not stop Google Cast session.', cause);
    }
    try {
      const mod = requireOptionalNativeModule<{
        purePlayerStopLocalServer?: () => Promise<void>;
      }>('ExpoVideo');
      void mod?.purePlayerStopLocalServer?.();
    } catch {}
  }, []);

  return {
    available: enabled && available,
    casting: enabled && casting,
    error,
    openControls,
    stopCasting,
  };
}
