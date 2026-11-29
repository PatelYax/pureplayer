import { useCallback, useState } from 'react';
import { Platform, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { requireNativeModule } from 'expo-modules-core';
import { colors, fonts } from '../theme';

export type VideoSeekCheckResult = {
  isSupportedFormat: boolean;
  format?: 'mkv' | 'webm' | string;
  isSeekable: boolean;
  needsRepair: boolean;
  canReplaceInPlace?: boolean;
  cuesOffset?: number;
  missingCuesEntirely?: boolean;
  error?: string;
};

export type VideoSeekRepairResult = {
  success: boolean;
  fixedUri: string;
  replacedInPlace?: boolean;
  alreadySeekable?: boolean;
  error?: string;
};

export type CheckAndRepairOptions = {
  /**
   * If true, overwrites the 14-byte SeekHead in-place without creating a duplicate file.
   * If false, creates a copy named "[file]_fixed.mkv" (or "_fixed.webm").
   * Defaults to true.
   */
  replaceFile?: boolean;
  /**
   * If true, immediately repairs if needed without returning early or asking user.
   * Useful for download managers and background pipelines.
   * Defaults to false.
   */
  autoFix?: boolean;
};

export type VideoSeekFixStatus = 'idle' | 'checking' | 'repairing' | 'ready' | 'error';

function getNativeVideoModule() {
  if (Platform.OS !== 'android') return null;
  try {
    return requireNativeModule('ExpoVideo');
  } catch {
    return null;
  }
}

/**
 * Direct async utility to check if a video is seekable without modifying it.
 * Returns true if the video is seekable (or not an MKV/WebM container).
 * Returns false if it is an unseekable MKV/WebM missing direct Cues in the primary SeekHead.
 */
export async function isVideoSeekableAsync(uri: string): Promise<boolean> {
  const nativeModule = getNativeVideoModule();
  if (!nativeModule?.purePlayerCheckMkvSeekable || !uri) return true;
  try {
    const check: VideoSeekCheckResult = await nativeModule.purePlayerCheckMkvSeekable(uri);
    if (!check.isSupportedFormat) return true;
    return check.isSeekable && !check.needsRepair;
  } catch {
    return true;
  }
}

/**
 * Direct async utility to repair an unseekable MKV or WebM file.
 * @param uri Video file URI
 * @param replaceFile true to replace in-place (default, 5ms), false to create _fixed copy beside it
 */
export async function repairVideoAsync(
  uri: string,
  replaceFile: boolean = true,
): Promise<{ success: boolean; uri: string; error?: string }> {
  const nativeModule = getNativeVideoModule();
  if (!nativeModule?.purePlayerRepairMkv || !uri) {
    return { success: false, uri, error: 'Native module not available' };
  }
  try {
    const repair: VideoSeekRepairResult = await nativeModule.purePlayerRepairMkv(uri, replaceFile);
    return {
      success: repair.success,
      uri: repair.fixedUri || uri,
      error: repair.error,
    };
  } catch (err) {
    return {
      success: false,
      uri,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Direct async utility to check and/or repair an MKV or WebM file.
 * Perfect for background pipelines, download managers, or non-UI usage.
 */
export async function checkAndRepairVideoAsync(
  uri: string,
  options: CheckAndRepairOptions = {},
): Promise<{
  isSeekable: boolean;
  wasFixed: boolean;
  uri: string;
  format?: string;
  error?: string;
}> {
  const { replaceFile = true, autoFix = false } = options;
  const nativeModule = getNativeVideoModule();

  if (!nativeModule?.purePlayerCheckMkvSeekable || !uri) {
    return { isSeekable: true, wasFixed: false, uri };
  }

  try {
    const check: VideoSeekCheckResult = await nativeModule.purePlayerCheckMkvSeekable(uri);

    if (!check.isSupportedFormat || check.isSeekable || !check.needsRepair) {
      return { isSeekable: check.isSeekable, wasFixed: false, uri, format: check.format };
    }

    if (!autoFix) {
      return { isSeekable: false, wasFixed: false, uri, format: check.format };
    }

    const repair: VideoSeekRepairResult = await nativeModule.purePlayerRepairMkv(uri, replaceFile);
    if (repair.success && repair.fixedUri) {
      return { isSeekable: true, wasFixed: true, uri: repair.fixedUri, format: check.format };
    }

    return { isSeekable: false, wasFixed: false, uri, format: check.format, error: repair.error };
  } catch (err) {
    return {
      isSeekable: true,
      wasFixed: false,
      uri,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Backward-compatible alias
export const checkAndRepairMkvAsync = checkAndRepairVideoAsync;

export type VideoSeekDialogState = {
  visible: boolean;
  uri: string;
  fileName: string;
  formatLabel: string;
  replaceFile: boolean;
  repairing: boolean;
  onProceed: (targetUri: string) => void;
};

/**
 * Universal React Hook for checking MKV & WebM seekability, tracking status/loading,
 * and handling the repair modal or direct automated fixes.
 */
export function useVideoSeekFixer() {
  const [status, setStatus] = useState<VideoSeekFixStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [format, setFormat] = useState<string | undefined>(undefined);
  const [wasFixed, setWasFixed] = useState(false);
  const [dialogState, setDialogState] = useState<VideoSeekDialogState | null>(null);

  /**
   * One-line asynchronous function that checks and repairs the video, updating
   * `status` ('checking' -> 'repairing' -> 'ready' | 'error') and `isLoading`.
   * Ideal for download managers to show progress or loading spinners.
   */
  const fixVideo = useCallback(
    async (
      uri: string,
      options: CheckAndRepairOptions = { replaceFile: true, autoFix: true },
    ) => {
      setStatus('checking');
      setError(null);
      setWasFixed(false);

      const nativeModule = getNativeVideoModule();
      if (!nativeModule?.purePlayerCheckMkvSeekable || !uri) {
        setStatus('ready');
        return { isSeekable: true, wasFixed: false, uri };
      }

      try {
        const check: VideoSeekCheckResult = await nativeModule.purePlayerCheckMkvSeekable(uri);
        setFormat(check.format);

        if (!check.isSupportedFormat || check.isSeekable || !check.needsRepair) {
          setStatus('ready');
          return { isSeekable: check.isSeekable, wasFixed: false, uri, format: check.format };
        }

        if (!options.autoFix) {
          setStatus('ready');
          return { isSeekable: false, wasFixed: false, uri, format: check.format };
        }

        setStatus('repairing');
        const repair: VideoSeekRepairResult = await nativeModule.purePlayerRepairMkv(
          uri,
          options.replaceFile ?? true,
        );

        if (repair.success && repair.fixedUri) {
          setWasFixed(true);
          setStatus('ready');
          return { isSeekable: true, wasFixed: true, uri: repair.fixedUri, format: check.format };
        }

        const errMsg = repair.error || 'Failed to repair video';
        setError(errMsg);
        setStatus('error');
        return { isSeekable: false, wasFixed: false, uri, format: check.format, error: errMsg };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        setError(errMsg);
        setStatus('error');
        return { isSeekable: true, wasFixed: false, uri, error: errMsg };
      }
    },
    [],
  );

  /**
   * Call this when a file is picked or finished downloading.
   * If the file is already seekable (or not MKV/WebM), onReady(uri) fires immediately.
   * If unseekable, the repair dialog opens (or auto-fixes if autoFix is true).
   */
  const inspectAndPrepare = useCallback(
    async (
      uri: string,
      onReady: (finalUri: string) => void,
      options: { autoFix?: boolean; defaultReplaceFile?: boolean } = {},
    ) => {
      const { autoFix = false, defaultReplaceFile = true } = options;
      setStatus('checking');
      setError(null);

      const nativeModule = getNativeVideoModule();
      if (!nativeModule?.purePlayerCheckMkvSeekable || !uri) {
        setStatus('ready');
        onReady(uri);
        return;
      }

      try {
        const check: VideoSeekCheckResult = await nativeModule.purePlayerCheckMkvSeekable(uri);
        setFormat(check.format);

        if (!check.isSupportedFormat || check.isSeekable || !check.needsRepair) {
          setStatus('ready');
          onReady(uri);
          return;
        }

        const formatLabel = check.format?.toUpperCase() || 'MKV / WebM';

        if (autoFix) {
          setStatus('repairing');
          const repair: VideoSeekRepairResult = await nativeModule.purePlayerRepairMkv(
            uri,
            defaultReplaceFile,
          );
          const finalUri = repair.success && repair.fixedUri ? repair.fixedUri : uri;
          setWasFixed(repair.success);
          setStatus('ready');
          onReady(finalUri);
          return;
        }

        let fileName = 'Downloaded Video';
        try {
          const decoded = decodeURIComponent(uri);
          const parts = decoded.split('/');
          fileName = parts[parts.length - 1] || fileName;
        } catch {}

        setStatus('idle');
        setDialogState({
          visible: true,
          uri,
          fileName,
          formatLabel,
          replaceFile: defaultReplaceFile,
          repairing: false,
          onProceed: onReady,
        });
      } catch (err) {
        setStatus('ready');
        onReady(uri);
      }
    },
    [],
  );

  const confirmRepair = useCallback(async () => {
    if (!dialogState) return;
    setStatus('repairing');
    const nativeModule = getNativeVideoModule();
    setDialogState((prev) => (prev ? { ...prev, repairing: true } : null));

    try {
      const repair: VideoSeekRepairResult = await nativeModule.purePlayerRepairMkv(
        dialogState.uri,
        dialogState.replaceFile,
      );
      const finalUri = repair.success && repair.fixedUri ? repair.fixedUri : dialogState.uri;
      const onProceed = dialogState.onProceed;
      setWasFixed(repair.success);
      setStatus('ready');
      setDialogState(null);
      onProceed(finalUri);
    } catch (err) {
      const onProceed = dialogState.onProceed;
      const originalUri = dialogState.uri;
      setError(err instanceof Error ? err.message : String(err));
      setStatus('error');
      setDialogState(null);
      onProceed(originalUri);
    }
  }, [dialogState]);

  const skipRepair = useCallback(() => {
    if (!dialogState) return;
    const onProceed = dialogState.onProceed;
    const uri = dialogState.uri;
    setStatus('ready');
    setDialogState(null);
    onProceed(uri);
  }, [dialogState]);

  const isVideoSeekable = useCallback(async (uri: string) => {
    return isVideoSeekableAsync(uri);
  }, []);

  const repairVideo = useCallback(async (uri: string, replaceFile: boolean = true) => {
    setStatus('repairing');
    setError(null);
    const res = await repairVideoAsync(uri, replaceFile);
    if (res.success) {
      setWasFixed(true);
      setStatus('ready');
    } else {
      setError(res.error || 'Repair failed');
      setStatus('error');
    }
    return res;
  }, []);

  const toggleReplaceFile = useCallback((val: boolean) => {
    setDialogState((prev) => (prev ? { ...prev, replaceFile: val } : null));
  }, []);

  return {
    status,
    isLoading: status === 'checking' || status === 'repairing',
    error,
    format,
    wasFixed,
    isVideoSeekable,
    repairVideo,
    fixVideo,
    inspectAndPrepare,
    checkAndRepairAsync: checkAndRepairVideoAsync,
    isVideoSeekableAsync,
    repairVideoAsync,
    dialogState,
    confirmRepair,
    skipRepair,
    toggleReplaceFile,
  };
}

// Backward-compatible alias
export const useMkvSeekFixer = useVideoSeekFixer;

/**
 * Clean UI Modal Component for repairing unseekable MKV / WebM videos
 */
export function VideoSeekRepairModal({
  dialogState,
  onConfirm,
  onSkip,
  onToggleReplaceFile,
}: {
  dialogState: VideoSeekDialogState | null;
  onConfirm: () => void;
  onSkip: () => void;
  onToggleReplaceFile: (val: boolean) => void;
}) {
  if (!dialogState || !dialogState.visible) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onSkip}>
      <View style={styles.overlay}>
        <View style={styles.dialog}>
          <Text style={styles.title}>Unseekable {dialogState.formatLabel} Detected</Text>
          <Text style={styles.description}>
            This video is missing a direct seek index (Cues). In standard Android players,
            dragging the timeline will fail and snap back to 0:00.
          </Text>
          <Text numberOfLines={1} style={styles.fileName}>
            {dialogState.fileName}
          </Text>

          <View style={styles.options}>
            <TouchableOpacity
              style={styles.optionRow}
              activeOpacity={0.7}
              onPress={() => onToggleReplaceFile(true)}
            >
              <View style={[styles.radio, dialogState.replaceFile && styles.radioActive]} />
              <View style={styles.optionTextContainer}>
                <Text style={styles.optionTitle}>Replace original file (Recommended)</Text>
                <Text style={styles.optionSub}>Saves storage; patches header in 5ms.</Text>
              </View>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.optionRow}
              activeOpacity={0.7}
              onPress={() => onToggleReplaceFile(false)}
            >
              <View style={[styles.radio, !dialogState.replaceFile && styles.radioActive]} />
              <View style={styles.optionTextContainer}>
                <Text style={styles.optionTitle}>Create a copy beside it</Text>
                <Text style={styles.optionSub}>
                  Keeps original; creates [file]_fixed.{dialogState.formatLabel.toLowerCase()}.
                </Text>
              </View>
            </TouchableOpacity>
          </View>

          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.button, styles.secondaryButton]}
              onPress={onSkip}
              disabled={dialogState.repairing}
            >
              <Text style={styles.secondaryText}>Play Without Repair</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.button, styles.primaryButton]}
              onPress={onConfirm}
              disabled={dialogState.repairing}
            >
              <Text style={styles.primaryText}>
                {dialogState.repairing ? 'Repairing...' : 'Repair & Play'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

// Backward-compatible alias
export const MkvRepairModal = VideoSeekRepairModal;

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  dialog: {
    width: '100%',
    maxWidth: 440,
    backgroundColor: '#101F39',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#274266',
    padding: 22,
    gap: 14,
  },
  title: {
    fontSize: 19,
    fontFamily: fonts.bold,
    color: '#FFB84D',
    letterSpacing: -0.3,
  },
  description: {
    fontSize: 14,
    color: colors.text,
    lineHeight: 20,
    fontFamily: fonts.regular,
  },
  fileName: {
    fontSize: 12,
    color: colors.muted,
    fontFamily: fonts.regular,
    backgroundColor: '#0A1324',
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 6,
  },
  options: {
    gap: 10,
    marginVertical: 4,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  radio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: '#3B82F6',
    marginTop: 2,
  },
  radioActive: {
    backgroundColor: '#3B82F6',
  },
  optionTextContainer: {
    flex: 1,
  },
  optionTitle: {
    color: colors.text,
    fontSize: 14,
    fontFamily: fonts.bold,
  },
  optionSub: {
    color: colors.muted,
    fontSize: 12,
    fontFamily: fonts.regular,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 8,
  },
  button: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 10,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryButton: {
    backgroundColor: '#3B82F6',
  },
  secondaryButton: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: '#274266',
  },
  primaryText: {
    color: '#FFF',
    fontFamily: fonts.bold,
    fontSize: 14,
  },
  secondaryText: {
    color: colors.muted,
    fontFamily: fonts.regular,
    fontSize: 14,
  },
});
