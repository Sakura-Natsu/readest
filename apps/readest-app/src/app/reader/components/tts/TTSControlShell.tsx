import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import env from '@/services/environment';
import type { TTSSpeakDetail } from '@/app/reader/hooks/useTTSControl';
import {
  DEFAULT_PARAGRAPH_GAP_SEC,
  DEFAULT_SENTENCE_GAP_SEC,
  scaleGapForRate,
} from '@/services/tts/gap';
import { releaseUnblockAudio, unblockAudio } from '@/services/tts/ttsMediaBridge';
import {
  asTTSController,
  getBookHashFromKey,
  ttsSessionManager,
} from '@/services/tts/TTSSessionManager';
import { ensureSharedAudioContext } from '@/services/tts/WebAudioPlayer';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Insets } from '@/types/misc';
import { eventDispatcher } from '@/utils/event';

const LazyTTSControl = React.lazy(() => import('./TTSControl'));

export interface TTSControlShellProps {
  bookKey: string;
  gridInsets: Insets;
}

const hasAdoptableSession = (bookKey: string): boolean => {
  const bookHash = getBookHashFromKey(bookKey);
  const session = ttsSessionManager.getSessionByHash(bookHash);
  const sessionController = asTTSController(session?.controller);
  if (!sessionController || sessionController.terminated) return false;
  const bookKeys = useReaderStore.getState().bookKeys ?? [];
  const primaryKey = bookKeys.find((k) => getBookHashFromKey(k) === bookHash);
  return primaryKey === bookKey;
};

/**
 * Lightweight activation shell for TTSControl.
 *
 * Keeps plain-text reading free of TTS UI/engine bundles and reactive store
 * subscriptions while preserving synchronous WebKit gesture-path audio unlock,
 * background session adoption/replacement, and inactive rate persistence.
 */
const TTSControlShell: React.FC<TTSControlShellProps> = React.memo(({ bookKey, gridInsets }) => {
  const { envConfig } = useEnv();
  const envConfigRef = useRef(envConfig);
  envConfigRef.current = envConfig;

  const [isMounted, setIsMounted] = useState(() => hasAdoptableSession(bookKey));
  const [pendingStart, setPendingStart] = useState<TTSSpeakDetail | null>(null);

  const isInnerReadyRef = useRef(false);
  const pendingStartRef = useRef<TTSSpeakDetail | null>(null);

  // Check for a replaced session (unmounted book) or an adoptable live session
  // for this book on mount and when bookKey changes.
  useEffect(() => {
    const active = ttsSessionManager.getActiveSession();
    if (!active) return;
    const bookKeys = useReaderStore.getState().bookKeys ?? [];
    const mountedHashes = bookKeys.map(getBookHashFromKey);
    if (!mountedHashes.includes(active.bookHash)) {
      void ttsSessionManager.stopActive('replaced');
      return;
    }
    if (hasAdoptableSession(bookKey)) {
      setIsMounted(true);
    }
  }, [bookKey]);

  useEffect(() => {
    const handleTTSSpeak = (event: CustomEvent) => {
      const detail = event.detail as TTSSpeakDetail | undefined;
      if (detail?.bookKey !== bookKey) return;
      // Once TTSControl is mounted, useTTSControl handles tts-speak directly.
      if (isInnerReadyRef.current) return;

      // Synchronous gesture-path audio unlock before any async chunk load awaits.
      unblockAudio();
      void ensureSharedAudioContext();

      // Coalesce rapid double-clicks during chunk load into a single start request.
      if (!pendingStartRef.current) {
        pendingStartRef.current = detail;
        setPendingStart(detail);
      }
      setIsMounted(true);
    };

    const handleTTSStop = async (event: CustomEvent) => {
      const detail = event.detail as { bookKey?: string } | undefined;
      if (detail?.bookKey !== bookKey) return;
      // Once TTSControl is mounted, useTTSControl handles tts-stop directly.
      if (isInnerReadyRef.current) return;

      const hadPendingStart = pendingStartRef.current !== null;
      pendingStartRef.current = null;
      setPendingStart(null);
      setIsMounted(false);
      if (hadPendingStart) {
        releaseUnblockAudio();
      }
      await ttsSessionManager.stopBook(getBookHashFromKey(bookKey), 'user');
    };

    const handleTTSSetRate = (event: CustomEvent) => {
      const detail = event.detail as { bookKey?: string; rate?: number } | undefined;
      if (detail?.bookKey !== bookKey || typeof detail.rate !== 'number') return;
      // Once TTSControl is mounted, useTTSControl handles tts-set-rate directly.
      if (isInnerReadyRef.current) return;

      const rate = detail.rate;
      const sentenceGap = scaleGapForRate(DEFAULT_SENTENCE_GAP_SEC, rate);
      const paragraphGap = scaleGapForRate(DEFAULT_PARAGRAPH_GAP_SEC, rate);

      const { getViewSettings, setViewSettings } = useReaderStore.getState();
      const viewSettings = getViewSettings?.(bookKey);
      if (viewSettings) {
        viewSettings.ttsRate = rate;
        viewSettings.ttsSentenceGap = sentenceGap;
        viewSettings.ttsParagraphGap = paragraphGap;
        setViewSettings?.(bookKey, viewSettings);
      }

      const { settings, setSettings, saveSettings } = useSettingsStore.getState();
      if (settings?.globalViewSettings) {
        settings.globalViewSettings.ttsSentenceGap = sentenceGap;
        settings.globalViewSettings.ttsParagraphGap = paragraphGap;
        setSettings(settings);
        void saveSettings(envConfigRef.current ?? env, settings);
      }
    };

    eventDispatcher.on('tts-speak', handleTTSSpeak);
    eventDispatcher.on('tts-stop', handleTTSStop);
    eventDispatcher.on('tts-set-rate', handleTTSSetRate);

    return () => {
      eventDispatcher.off('tts-speak', handleTTSSpeak);
      eventDispatcher.off('tts-stop', handleTTSStop);
      eventDispatcher.off('tts-set-rate', handleTTSSetRate);
      if (pendingStartRef.current !== null && !isInnerReadyRef.current) {
        pendingStartRef.current = null;
        releaseUnblockAudio();
      }
    };
  }, [bookKey]);

  const handleConsumePendingStart = useCallback(() => {
    pendingStartRef.current = null;
    setPendingStart(null);
  }, []);

  const handleInnerMount = useCallback(() => {
    isInnerReadyRef.current = true;
  }, []);

  const handleInnerUnmount = useCallback(() => {
    isInnerReadyRef.current = false;
  }, []);

  const handleIdle = useCallback(() => {
    if (pendingStartRef.current || hasAdoptableSession(bookKey)) return;
    isInnerReadyRef.current = false;
    setIsMounted(false);
  }, [bookKey]);

  if (!isMounted) return null;

  return (
    <Suspense fallback={null}>
      <LazyTTSControl
        bookKey={bookKey}
        gridInsets={gridInsets}
        pendingStart={pendingStart}
        onConsumePendingStart={handleConsumePendingStart}
        onMount={handleInnerMount}
        onUnmount={handleInnerUnmount}
        onIdle={handleIdle}
      />
    </Suspense>
  );
});

TTSControlShell.displayName = 'TTSControlShell';

export default TTSControlShell;
