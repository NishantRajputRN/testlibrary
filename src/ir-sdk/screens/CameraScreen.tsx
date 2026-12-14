import AsyncStorage from '@react-native-async-storage/async-storage';
import { DeletePhotoDialog } from '../components/DeletePhotoDialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  Share,
  Animated,
  Image,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  Camera,
  useCameraDevices,
  usePhotoOutput,
  type CameraRef,
  useCameraPermission,
} from 'react-native-vision-camera';
import Orientation, { OrientationType } from 'react-native-orientation-locker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import NativeIrSdk from '../../NativeIrSdk';
import {
  SHELF_GHOST_GUIDE_PERCENT as ghostPercent,
  SHELF_MAX_LIVE_OVERLAP_PERCENT,
  SHELF_PANORAMA_MIN_OVERLAP_PERCENT,
} from '../native/ImageProcessing';
import { CameraOverlay } from '../components/CameraOverlay';
import { ActionButton } from '../components/ui';
import { useAlignment } from '../hooks/useAlignment';
import { useAudit } from '../context/AuditContext';
import { captureShelfPhoto, ensureCapturedPhotoExifOrientation } from '../camera/capture';
import {
  createImageFingerprint,
  DUPLICATE_SIMILARITY_THRESHOLD,
  imageSimilarity,
  isSeverelyBlurry,
  verifyDuplicateMatch,
} from '../camera/duplicateDetection';

function toLocalIsoTimestamp(date: Date) {
  const pad = (value: number, length = 2) =>
    String(value).padStart(length, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const offsetSign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  const timezoneOffset = `${offsetSign}${pad(
    Math.floor(absoluteOffset / 60)
  )}:${pad(absoluteOffset % 60)}`;

  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    timezoneOffset
  );
}

const ENABLE_SHELF_BLUR_AND_DUPLICATE_CHECKS = false;
const MIN_AUTO_CAPTURE_OVERLAP_PERCENT = 20;

function encodePreviewPixels(pixels: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let encoded = '';
  for (let i = 0; i < pixels.length; i += 3) {
    const a = pixels[i]!;
    const hasB = i + 1 < pixels.length;
    const hasC = i + 2 < pixels.length;
    const b = hasB ? pixels[i + 1]! : 0;
    const c = hasC ? pixels[i + 2]! : 0;
    encoded += alphabet.charAt(a >> 2) + alphabet.charAt(((a & 3) << 4) | (b >> 4)) +
      (hasB ? alphabet.charAt(((b & 15) << 2) | (c >> 6)) : '=') +
      (hasC ? alphabet.charAt(c & 63) : '=');
  }
  return encoded;
}

function cameraErrorSummary(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/(?:https?:\/\/|file:\/\/|content:\/\/|\/data\/|\/storage\/|\/var\/)\S+/gi, '[location]').slice(0, 700);
}

export function CameraScreen() {
  const insets = useSafeAreaInsets();
  const {
    metadata,
    orientation,
    orientationSelected,
    setImage,
    saveCurrentImage,
    setOrientation,
    goToStep,
    onClose,
    onFinish,
    capturedImages,
    undoLastCapture,
    resumedImageCount,
    captureDirection,
    captureFlowLocked,
    overlapGuideImageUri,
    recaptureReferenceUri,
    enableOrientationGyroValidation,
    sideOverlapGuide,
    requiresStackEndOverlap,
    setCaptureDirection,
  } = useAudit();
  const { hasPermission, requestPermission } = useCameraPermission();
  const devices = useCameraDevices();
  const camera = useRef<CameraRef>(null);
  const captureFlash = useRef(new Animated.Value(0)).current;
  useEffect(() => () => captureFlash.stopAnimation(), [captureFlash]);
  const [flash, setFlash] = useState<'off' | 'on'>('off');
  const [cameraReady, setCameraReady] = useState(false);
  const [livePreviewResolution, setLivePreviewResolution] = useState<{ width: number; height: number }>();
  const cameraEvents = useRef<Array<{ time: string; event: string; details?: unknown }>>([]);
  const recentLiveChecks = useRef<typeof cameraEvents.current>([]);
  const recordCameraEvent = (event: string, details?: unknown) => {
    const buffer = event.startsWith('live-overlap') ? recentLiveChecks : cameraEvents;
    buffer.current.push({ time: new Date().toISOString(), event, details });
    if (buffer.current.length > (buffer === recentLiveChecks ? 16 : 100)) buffer.current.shift();
  };
  const [appState, setAppState] = useState(AppState.currentState);
  const cameraInForeground = appState == null || appState === 'active';
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      setAppState(state);
      recordCameraEvent('app-state', state);
    });
    setAppState(AppState.currentState);
    return () => subscription.remove();
  }, []);

  const [busy, setBusy] = useState(false);
  const activeCapture = useRef<number | null>(null);
  useEffect(() => () => { activeCapture.current = null; }, []);
  const [uploading, setUploading] = useState(false);
  const [showUndoDialog, setShowUndoDialog] = useState(false);
  const [error, setError] = useState<string>();
  const [overlapRetake, setOverlapRetake] = useState(false);
  const [duplicateMatchPercent, setDuplicateMatchPercent] = useState<number | null>();
  const [deviceOrientation, setDeviceOrientation] = useState<OrientationType>();
  const [cameraViewport, setCameraViewport] = useState<{
    width: number;
    height: number;
    landscape: boolean;
  }>();
  const { width, height } = useWindowDimensions();
  const isLandscape = width > height;
  const device = devices.find((item) => item.position === 'back') ?? devices[0];
  const compatibilityKey = device
    ? `ir-sdk-camera-balanced:${Platform.OS}:${Platform.Version}:${device.id}`
    : undefined;
  const [loadedCompatibilityKey, setLoadedCompatibilityKey] = useState<string>();
  const [balancedFallback, setBalancedFallback] = useState(false);
  useEffect(() => {
    if (!compatibilityKey) return;
    let cancelled = false;
    void AsyncStorage.getItem(compatibilityKey).then(value => {
      if (!cancelled) setBalancedFallback(value === 'true');
    }).catch(() => {
      if (!cancelled) setBalancedFallback(false);
    }).finally(() => {
      if (!cancelled) setLoadedCompatibilityKey(compatibilityKey);
    });
    return () => { cancelled = true; };
  }, [compatibilityKey]);
  const qualityPrioritization = device?.supportsSpeedQualityPrioritization && !balancedFallback
    ? 'speed' : 'balanced';
  const [cameraAttempt, setCameraAttempt] = useState(0);
  const retryPending = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
  }, []);
  useEffect(() => {
    if (Platform.OS !== 'android' || !hasPermission || !device ||
        loadedCompatibilityKey !== compatibilityKey || !cameraInForeground || uploading || cameraReady) return;

    // Some devices stall opening without sending a native stream error.
    const timeout = setTimeout(() => {
      if (retryPending.current || AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
      recordCameraEvent('camera-startup-timeout', { cameraAttempt, qualityPrioritization });
      if (qualityPrioritization === 'speed') {
        setError('Restarting camera…');
        setBalancedFallback(true);
      } else if (cameraAttempt < 2) {
        setError('Restarting camera…');
        setCameraAttempt(attempt => Math.min(attempt + 1, 2));
      } else {
        setError('Camera could not start. Close the camera and open it again.');
      }
    }, 6000);
    return () => clearTimeout(timeout);
  }, [hasPermission, device?.id, loadedCompatibilityKey, compatibilityKey, cameraInForeground,
    uploading, cameraReady, qualityPrioritization, cameraAttempt]);

  const targetResolution = useMemo(() => {
    const supported = device?.getSupportedResolutions('photo') ?? [];
    const maximumArea = [12_000_000, 3_100_000, 1_000_000][cameraAttempt] ?? 1_000_000;
    const standard = supported.filter(size => size.width * size.height <= maximumArea);
    const candidates = standard.length ? standard : supported;
    return candidates.reduce<{ width: number; height: number } | undefined>(
      (selected, size) => {
        if (!selected) return size;
        const area = size.width * size.height;
        const selectedArea = selected.width * selected.height;
        return standard.length
          ? area > selectedArea ? size : selected
          : area < selectedArea ? size : selected;
      },
      undefined
    );
  }, [device, cameraAttempt]);
  const photoOutput = usePhotoOutput({
    targetResolution,
    containerFormat: 'jpeg',
    quality: 0.8,
    qualityPrioritization,
  });
  const outputs = useMemo(() => [photoOutput], [photoOutput]);
  useEffect(() => {
    setCameraReady(false);
    setLivePreviewResolution(undefined);
    recordCameraEvent('camera-configuration', {
      cameraId: device?.id, cameraName: device?.name, permission: hasPermission,
      targetResolution, cameraAttempt, implementationMode: 'compatible',
      qualityPrioritization,
    });
  }, [device?.id, hasPermission, targetResolution, qualityPrioritization]);

  const deviceIsPortrait =
    deviceOrientation === OrientationType.PORTRAIT ||
    deviceOrientation === OrientationType['PORTRAIT-UPSIDEDOWN'];
  const deviceIsLandscape =
    deviceOrientation === OrientationType['LANDSCAPE-LEFT'] ||
    deviceOrientation === OrientationType['LANDSCAPE-RIGHT'];
  const captureOrientation = orientationSelected
    ? orientation
    : deviceIsLandscape || (!deviceIsPortrait && isLandscape)
      ? 'landscape'
      : 'portrait';
  const lastCapturedImage = capturedImages[capturedImages.length - 1];
  const alignment = useAlignment(
    hasPermission && cameraInForeground && !uploading,
    captureOrientation,
    captureOrientation === 'landscape'
      ? lastCapturedImage?.captureMetadata?.landscapePitchBaseline
      : undefined
  );
  const wrongOrientation =
    orientationSelected &&
    (orientation === 'landscape' ? deviceIsPortrait : deviceIsLandscape);
  const previousImageUri = lastCapturedImage?.imageUri;
  const recaptureGuideUri =
    capturedImages.length === 0 ? recaptureReferenceUri : undefined;
  const ghostImageUri = overlapGuideImageUri ?? previousImageUri ?? recaptureGuideUri;
  const ghostGuideDirection = captureDirection ?? (recaptureGuideUri ? 'down' : undefined);
  const isProductFrontBackCapture =
    metadata.captureMode === 'product-front-back';
  // The scanner supplies the barcode photo. Capture the facing and gramage next.
  const requiredImageCount = 1;
  const directionRequired = Boolean(
    !isProductFrontBackCapture && previousImageUri && !captureDirection
  );
  const hasFacingImage = capturedImages.some(
    (image) => image.imageRole === 'facing'
  );
  const hasBarcodeImage = capturedImages.some(
    (image) => image.imageRole === 'barcode'
  );
  const hasGramagePhoto = capturedImages.some(image => image.imageRole === 'additional');
  const captureGuide = isProductFrontBackCapture
    ? !hasFacingImage
      ? 'Capture product facing image'
      : !hasBarcodeImage
        ? 'Capture product backside/barcode image'
        : hasGramagePhoto
          ? 'Capture additional product images or upload'
          : 'Capture the product weight or volume (gramage)'
    : '';
  const canUpload = isProductFrontBackCapture
    ? hasBarcodeImage && hasFacingImage && hasGramagePhoto
    : capturedImages.length - resumedImageCount >= requiredImageCount;
  const portraitPreviewWidth = cameraViewport?.landscape === false
    ? cameraViewport.width : width;
  const previewHeight = isLandscape ? height
    : cameraViewport?.landscape === false
      ? cameraViewport.height : Math.max(360, height - 227);
  const landscapeControlsWidth = 76;
  const landscapeControlsRight = 20 + insets.right;
  // Let the preview tuck underneath the control rail while keeping controls above it.
  const landscapeCameraRight =
    landscapeControlsWidth + landscapeControlsRight - 96;
  const measuredLandscapeViewport =
    cameraViewport?.landscape === true ? cameraViewport : undefined;
  const landscapeCameraWidth = Math.max(
    1,
    measuredLandscapeViewport?.width ?? width - landscapeCameraRight
  );
  const landscapeCameraHeight = Math.max(
    1,
    measuredLandscapeViewport?.height ?? height
  );
  // This camera enables photo only. Its native preview follows the photo
  // aspect ratio, so use that same ratio to exclude the black side bars.
  const previewResolution = livePreviewResolution ?? photoOutput.currentResolution ?? targetResolution;
  const formatWidth = previewResolution?.width ?? width;
  const formatHeight = previewResolution?.height ?? height;
  const landscapePreviewAspect =
    Math.max(formatWidth, formatHeight) /
    Math.max(1, Math.min(formatWidth, formatHeight));
  const landscapePreviewWidth = Math.min(
    landscapeCameraWidth,
    landscapeCameraHeight * landscapePreviewAspect
  );
  const landscapePreviewHeight = Math.min(
    landscapeCameraHeight,
    landscapeCameraWidth / landscapePreviewAspect
  );
  const landscapePreviewLeft =
    (landscapeCameraWidth - landscapePreviewWidth) / 2;
  const landscapePreviewTop =
    (landscapeCameraHeight - landscapePreviewHeight) / 2;
  const landscapeVisibleWidth = Math.max(
    1,
    Math.min(
      landscapeCameraWidth,
      width - landscapeControlsRight - landscapeControlsWidth
    )
  );
  const landscapeVisiblePreviewLeft = Math.min(
    landscapeVisibleWidth,
    landscapePreviewLeft
  );
  const landscapeVisiblePreviewRight = Math.max(
    landscapeVisiblePreviewLeft,
    Math.min(
      landscapeVisibleWidth,
      landscapePreviewLeft + landscapePreviewWidth
    )
  );
  const landscapeVisiblePreviewWidth = Math.max(
    1,
    landscapeVisiblePreviewRight - landscapeVisiblePreviewLeft
  );
  const landscapeGhostStripWidth =
    landscapeVisiblePreviewWidth * (ghostPercent / 100);
  // Anchor side strips to the visible photo edges. The shared preview
  // clip keeps them off the black bars while retaining full preview scale.
  // Match the live preview's full image scale; reveal only its bottom
  // overlap at the top of the next capture, inside the existing preview clip.
  const landscapeTopGhostWidth = landscapePreviewWidth;
  const landscapeTopGhostHeight = landscapePreviewHeight;
  const landscapeTopGhostVisibleHeight = ghostPercent / 100;
  const landscapeTopGhostLeft =
    landscapePreviewLeft - landscapeVisiblePreviewLeft;
  const renderGhostGuide = (
    imageUri: string,
    direction: NonNullable<typeof captureDirection>,
    showLabel: boolean
  ) => {
    const landscapeGhostLeft =
      direction === 'left'
        ? landscapeVisiblePreviewWidth - landscapeGhostStripWidth
        : 0;

    const ghostContainerStyle = isLandscape
      ? direction === 'left'
        ? {
            left: landscapeGhostLeft,
            top: 0,
            width: landscapeGhostStripWidth,
            height: landscapePreviewHeight,
          }
        : direction === 'right'
          ? {
              left: landscapeGhostLeft,
              top: 0,
              width: landscapeGhostStripWidth,
              height: landscapePreviewHeight,
            }
          : {
              left: 0,
              top: 0,
              width: landscapeVisiblePreviewWidth,
              height: landscapeTopGhostHeight * landscapeTopGhostVisibleHeight,
            }
      : direction === 'left'
        ? { top: 0, right: 0, bottom: 0, width: `${ghostPercent}%` }
        : direction === 'right'
          ? { top: 0, left: 0, bottom: 0, width: `${ghostPercent}%` }
          : { top: 0, left: 0, right: 0, height: `${ghostPercent}%` };
    const ghostImageStyle = isLandscape
      ? direction === 'left'
        ? {
            left: 0,
            top: 0,
            width: landscapePreviewWidth,
            height: landscapePreviewHeight,
          }
        : direction === 'right'
          ? {
              right: 0,
              top: 0,
              width: landscapePreviewWidth,
              height: landscapePreviewHeight,
            }
          : {
              left: landscapeTopGhostLeft,
              top: -landscapeTopGhostHeight * (1 - landscapeTopGhostVisibleHeight),
              width: landscapeTopGhostWidth,
              height: landscapeTopGhostHeight,
            }
      : direction === 'left'
        ? { left: 0, top: 0, width: portraitPreviewWidth, height: previewHeight }
        : direction === 'right'
          ? { right: 0, top: 0, width: portraitPreviewWidth, height: previewHeight }
          : { left: 0, bottom: 0, width: portraitPreviewWidth, height: previewHeight };
    const ghostBoundaryStyle =
      direction === 'left'
        ? styles.overlapGuideBoundaryLeft
        : direction === 'right'
          ? styles.overlapGuideBoundaryRight
          : styles.overlapGuideBoundaryBottom;

    return (
      <View
        pointerEvents="none"
        style={[styles.overlapGuide, ghostContainerStyle]}
      >
        <Image
          source={{ uri: imageUri }}
          resizeMode="cover"
          style={[styles.overlapGuideImage, ghostImageStyle]}
        />
        <View style={ghostBoundaryStyle} />
        {showLabel && (
          <View style={styles.overlapGuideLabel}>
            <Text style={styles.overlapGuideLabelText}>
              ALIGN PREVIOUS · AIM FOR {ghostPercent}%
            </Text>
          </View>
        )}
      </View>
    );
  };

  const overlapGuideContent = ghostImageUri && ghostGuideDirection ? (
    <>
      {sideOverlapGuide &&
        renderGhostGuide(sideOverlapGuide.imageUri, sideOverlapGuide.direction, false)}
      {renderGhostGuide(ghostImageUri, ghostGuideDirection, true)}
    </>
  ) : null;
  const overlapGuide = overlapGuideContent
    ? isLandscape
      ? <View
          pointerEvents="none"
          style={[
            styles.landscapeOverlapClip,
            {
              left: landscapeVisiblePreviewLeft,
              top: landscapePreviewTop,
              width: landscapeVisiblePreviewWidth,
              height: landscapePreviewHeight,
            },
          ]}
        >
          {overlapGuideContent}
        </View>
      : overlapGuideContent
    : null;

  // Leave exposure compensation unset so the camera's native auto-exposure
  // meters the live scene without an added positive bias that can wash out
  // bright shelf areas.
  const hasRequestedCamera = devices.some((item) => item.position === 'back');
  const canUseFlash = Boolean(
    device && device.position === 'back' && (device.hasFlash || device.hasTorch)
  );

  const toggleFlash = () => {
    if (!canUseFlash) {
      setFlash('off');
      setError('Flash is not available on this camera.');
      return;
    }
    setError(undefined);
    setFlash((value) => (value === 'off' ? 'on' : 'off'));
  };

  useEffect(() => {
    if (!hasPermission) {
      requestPermission().catch(() => setError('Permission request failed.'));
    }
  }, [hasPermission, requestPermission]);

  useEffect(() => {
    if (!canUseFlash) setFlash('off');
  }, [canUseFlash]);

  useEffect(() => {
    if (!cameraReady || !device?.supportsFocusMetering) return;
    camera.current?.focusTo({ x: width / 2, y: height / 2 }).catch(() => {
      // Continuous autofocus remains active when explicit focus is rejected.
    });
  }, [cameraReady, device?.supportsFocusMetering, height, width]);

  useEffect(() => {
    if (!orientationSelected) return;
    if (orientation === 'landscape') {
      Orientation.lockToLandscape();
    } else {
      Orientation.lockToPortrait();
    }
  }, [orientation, orientationSelected]);

  useEffect(() => {
    const updateDeviceOrientation = (nextOrientation: OrientationType) => {
      // FACE-UP, FACE-DOWN and UNKNOWN do not reliably describe whether the
      // phone is being held in portrait or landscape. Retain the last valid
      // physical orientation until the sensor reports a useful value.
      if (
        nextOrientation === OrientationType.PORTRAIT ||
        nextOrientation === OrientationType['PORTRAIT-UPSIDEDOWN'] ||
        nextOrientation === OrientationType['LANDSCAPE-LEFT'] ||
        nextOrientation === OrientationType['LANDSCAPE-RIGHT']
      ) {
        setDeviceOrientation(nextOrientation);
      }
    };

    Orientation.getDeviceOrientation(updateDeviceOrientation);
    Orientation.addDeviceOrientationListener(updateDeviceOrientation);
    return () => {
      Orientation.removeDeviceOrientationListener(updateDeviceOrientation);
    };
  }, []);

  const canCheckOverlap = Platform.OS === 'android' &&
    typeof NativeIrSdk.checkShelfOverlap === 'function';
  const overlapReference = canCheckOverlap && !isProductFrontBackCapture &&
    ghostGuideDirection ? ghostImageUri : undefined;
  const [liveOverlap, setLiveOverlap] = useState<{
    reference: string;
    direction: typeof ghostGuideDirection;
    landscape: boolean;
    matches: boolean;
    overlapPercent?: number;
    previewAspect?: number;
    hint: string;
  }>();

  const preferOriginalLandscapeFrame = useRef(false);
  useEffect(() => {
    preferOriginalLandscapeFrame.current = false;
  }, [device, isLandscape, landscapePreviewAspect]);

  useEffect(() => {
    setLiveOverlap(undefined);
    if (!overlapReference || !ghostGuideDirection || !cameraReady || !hasPermission || !device ||
        !cameraInForeground || busy || uploading || showUndoDialog || wrongOrientation || directionRequired) return;

    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let consecutiveMisses = 0;
    let tryAlternateFraming = false;
    let strongerFraming: boolean | undefined;
    let useMemoryFrames = typeof NativeIrSdk.checkLiveShelfPixels === 'function';
    const direction = ghostGuideDirection;
    const reference = overlapReference;
    const matchFrame = async (frame: Awaited<ReturnType<NonNullable<typeof camera.current>['takeSnapshot']>>, stronger: boolean) => {
      if (stopped || activeCapture.current !== null) return;
      const startedAt = performance.now();
      if (useMemoryFrames) {
        const scale = Math.min(1, (stronger ? 640 : 480) / Math.max(frame.width, frame.height));
        const preview = scale < 1
          ? frame.resize(Math.max(1, Math.round(frame.width * scale)), Math.max(1, Math.round(frame.height * scale)))
          : frame;
        let raw: Awaited<ReturnType<typeof preview.toRawPixelDataAsync>> | undefined;
        try {
          raw = await preview.toRawPixelDataAsync();
        } catch (error) {
          recordCameraEvent('live-overlap-memory-fallback', cameraErrorSummary(error));
        }
        if (stopped || activeCapture.current !== null) return;
        if (raw) {
          const offsets = raw.pixelFormat === 'unknown' ? undefined : raw.pixelFormat;
          const stride = raw.buffer.byteLength / raw.height;
          if (offsets && Number.isInteger(stride) && stride >= raw.width * offsets.length) {
            const bytes = new Uint8Array(raw.buffer);
            const red = offsets.indexOf('R');
            const green = offsets.indexOf('G');
            const blue = offsets.indexOf('B');
            const gray = new Uint8Array(raw.width * raw.height);
            for (let y = 0; y < raw.height; y++) {
              for (let x = 0; x < raw.width; x++) {
                const position = y * stride + x * offsets.length;
                gray[y * raw.width + x] = (77 * bytes[position + red] + 150 * bytes[position + green] +
                  29 * bytes[position + blue] + 128) >> 8;
              }
            }
            const result = await NativeIrSdk.checkLiveShelfPixels(
              reference, direction, SHELF_PANORAMA_MIN_OVERLAP_PERCENT,
              encodePreviewPixels(gray), raw.width, raw.height, stronger
            );
            recordCameraEvent('live-overlap-match', {
              direction, width: raw.width, height: raw.height, stronger, transport: 'memory',
              totalMs: Math.round(performance.now() - startedAt), ...result,
            });
            return result;
          }
        }
        useMemoryFrames = false;
      }
      const scale = Math.min(1, 800 / Math.max(frame.width, frame.height));
      const preview = scale < 1
        ? frame.resize(Math.round(frame.width * scale), Math.round(frame.height * scale))
        : frame;
      const path = await preview.saveToTemporaryFileAsync('jpg', 85);
      const jpegMs = Math.round(performance.now() - startedAt);
      try {
        if (stopped || activeCapture.current !== null) return;
        const result = await NativeIrSdk.checkShelfOverlap(
          reference, path, direction, SHELF_PANORAMA_MIN_OVERLAP_PERCENT, true, false
        );
        recordCameraEvent('live-overlap-match', {
          direction, width: preview.width, height: preview.height, jpegMs,
          totalMs: Math.round(performance.now() - startedAt), ...result,
        });
        return result;
      } finally {
        await NativeIrSdk.deleteFile(path).catch(() => {});
      }
    };
    const checkOverlap = async () => {
      try {
        if (stopped || activeCapture.current !== null) return;
        if (AppState.currentState !== 'active' || !camera.current) {
          if (!stopped) setLiveOverlap(undefined);
          return;
        }
        const snapshotStarted = performance.now();
        const snapshot = await camera.current.takeSnapshot();
        recordCameraEvent('live-overlap-snapshot', {
          ms: Math.round(performance.now() - snapshotStarted), width: snapshot.width, height: snapshot.height,
        });
        if (stopped || activeCapture.current !== null) return;
        const contentWidth = Math.min(snapshot.width, Math.round(snapshot.height * landscapePreviewAspect));
        const contentHeight = Math.min(snapshot.height, Math.round(snapshot.width / landscapePreviewAspect));
        const left = Math.floor((snapshot.width - contentWidth) / 2);
        const top = Math.floor((snapshot.height - contentHeight) / 2);
        const canCrop = isLandscape && (contentWidth < snapshot.width || contentHeight < snapshot.height);
        const crop = () => snapshot.crop(left, top, left + contentWidth, top + contentHeight);
        const preferOriginal = preferOriginalLandscapeFrame.current;
        const previousFraming = strongerFraming;
        const stronger = useMemoryFrames && previousFraming !== undefined;
        const usingAlternate = canCrop && !stronger && tryAlternateFraming;
        const usedCrop = canCrop && (stronger ? previousFraming === true : usingAlternate ? preferOriginal : !preferOriginal);
        const result = await matchFrame(usedCrop ? crop() : snapshot, stronger);
        if (stopped || activeCapture.current !== null || !result) return;

        // Run at most one match per snapshot. Try the alternate framing on a
        // fresh frame and remember it only when it produces valid alignment.
        if (result.matches && canCrop) preferOriginalLandscapeFrame.current = !usedCrop;
        const borderline = !result.matches && result.diagnostics?.some((line) => {
          const inliers = /only (\d+)\/(\d+) RANSAC inliers/.exec(line);
          if (!inliers) return false;
          const count = Number(inliers[1]);
          return count >= 9 && count / Number(inliers[2]) >= 0.25;
        });
        const repeatedMiss = !result.matches && consecutiveMisses % 3 === 1;
        strongerFraming = useMemoryFrames && !stronger && (borderline || repeatedMiss) ? usedCrop : undefined;
        tryAlternateFraming = canCrop && !result.matches && !usingAlternate && strongerFraming === undefined;
        const tooMuchOverlap = result.overlapPercent > SHELF_MAX_LIVE_OVERLAP_PERCENT;
        const tooLittleForAutoCapture = result.overlapPercent < MIN_AUTO_CAPTURE_OVERLAP_PERCENT;
        const matches = result.matches && !tooMuchOverlap && !tooLittleForAutoCapture;
        consecutiveMisses = matches ? 0 : consecutiveMisses + 1;
        recordCameraEvent('live-overlap-decision', { matches, tooMuchOverlap, tooLittleForAutoCapture, usedCrop, overlapPercent: result.overlapPercent });
        const move = direction === 'down' ? 'Move down' :
          direction === 'left' ? 'Move left' : 'Move right';
        let hint = 'Match a price tag or shelf edge in the guide';
        if (result.matches) {
          if (tooMuchOverlap) {
            hint = move + ' a little more';
          } else if (tooLittleForAutoCapture) {
            hint = 'Keep more of the previous shelf in view';
          } else if (Math.abs(result.drift) > 0.12) {
            hint = direction === 'down'
              ? (result.drift > 0 ? 'Move slightly left' : 'Move slightly right')
              : (result.drift > 0 ? 'Move slightly up' : 'Move slightly down');
          } else {
            hint = 'Ready to capture';
          }
        }
        if (!stopped) setLiveOverlap({
          reference: overlapReference, direction, landscape: isLandscape, matches, hint,
          overlapPercent: result.matches ? result.overlapPercent : undefined,
          previewAspect: result.matches && usedCrop ? contentWidth / contentHeight : undefined,
        });
      } catch (error) {
        if (!stopped) {
          consecutiveMisses++;
          recordCameraEvent('live-overlap-error', cameraErrorSummary(error));
          console.warn('[IR SDK][Camera] Live overlap check failed', error);
          setLiveOverlap({
            reference: overlapReference, direction, landscape: isLandscape, matches: false,
            hint: 'Alignment check unavailable. Hold steady to retry.',
          });
        }
      } finally {
        if (!stopped && activeCapture.current === null && AppState.currentState === 'active') {
          timer = setTimeout(checkOverlap, consecutiveMisses >= 3 ? 650 : 250);
        }
      }
    };
    timer = setTimeout(checkOverlap, 300);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [overlapReference, ghostGuideDirection, isLandscape, cameraReady, hasPermission,
    device, cameraInForeground, busy, uploading, showUndoDialog, wrongOrientation, directionRequired, landscapePreviewAspect]);

  const currentOverlap = liveOverlap?.reference === overlapReference &&
    liveOverlap?.direction === ghostGuideDirection && liveOverlap?.landscape === isLandscape
    ? liveOverlap : undefined;
  const overlapBadge = overlapReference ? (
    <View pointerEvents="none" style={[styles.overlapBadge, isLandscape && {
      left: landscapeVisiblePreviewLeft + 8,
      top: landscapePreviewTop + landscapePreviewHeight * 0.66,
    }]}>
      <Text style={styles.overlapBadgeText}>
        Overlap {currentOverlap?.overlapPercent == null
          ? '—'
          : `${Math.round(currentOverlap.overlapPercent)}%`}
      </Text>
    </View>
  ) : null;
  const overlapMatches = currentOverlap?.matches;
  const showOverlapFailure = Boolean(overlapReference) && overlapMatches === false;
  const showAlignedBorder = hasPermission && Boolean(device) && overlapMatches === true;
  const excessiveTilt = enableOrientationGyroValidation &&
    Math.max(Math.abs(alignment.horizontalError), Math.abs(alignment.verticalError)) > 15;
  const needsLiveOverlap = Platform.OS === 'android' && metadata.shelfType === 'shelf' &&
    !isProductFrontBackCapture && capturedImages.length > 0;
  const overlapPending = needsLiveOverlap && overlapMatches !== true;
  const captureDisabled = !hasPermission || !device || !cameraReady || !cameraInForeground ||
    busy || uploading || showUndoDialog || wrongOrientation || directionRequired || excessiveTilt || overlapPending;

  useEffect(() => {
    recordCameraEvent('capture-readiness', {
      hasPermission, hasDevice: Boolean(device), cameraReady, busy, uploading, wrongOrientation,
      directionRequired, excessiveTilt, overlapPending, captureDisabled,
    });
  }, [hasPermission, device?.id, cameraReady, busy, uploading, wrongOrientation, directionRequired, excessiveTilt, overlapPending, captureDisabled]);

  const capture = async (trigger: 'manual' | 'auto' = 'manual') => {
    if (captureDisabled || AppState.currentState !== 'active') {
      recordCameraEvent('capture-blocked', { trigger, captureDisabled, appState: AppState.currentState });
      return;
    }
    if (activeCapture.current || duplicateMatchPercent !== undefined) return;
    if (!hasPermission) {
      setError('Allow camera access before capturing.');
      return;
    }
    if (!camera.current) {
      setError('Camera is not ready yet.');
      return;
    }
    const shot = Date.now();
    const startedAt = performance.now();
    let stageStartedAt = startedAt;
    let stage = 'captureAndSave';
    let accepted = false;
    const durations: Record<string, number> = {};
    const nextStage = (name: string) => {
      const now = performance.now();
      durations[stage] = Math.round(now - stageStartedAt);
      recordCameraEvent('capture-stage', { shot, stage, ms: durations[stage] });
      stageStartedAt = now;
      stage = name;
    };
    recordCameraEvent('capture-start', {
      shot, trigger, captureOrientation, captureDirection, photoCount: capturedImages.length,
      liveOverlap: currentOverlap?.overlapPercent,
    });
    activeCapture.current = shot;
    setBusy(true);
    setLiveOverlap(undefined);
    setError(undefined);
    setOverlapRetake(false);
    captureFlash.stopAnimation();
    captureFlash.setValue(0.36);
    Animated.timing(captureFlash, {
      toValue: 0,
      duration: 220,
      useNativeDriver: true,
    }).start();
    let rejectedPhotoUri: string | undefined;
    try {
      const appTimestamp = toLocalIsoTimestamp(new Date(shot));
      const photo = await captureShelfPhoto(
        photoOutput,
        canUseFlash && device?.hasFlash ? flash : 'off'
      );
      rejectedPhotoUri = photo.imageUri;
      if (activeCapture.current !== shot) return;
      recordCameraEvent('photo-saved', { shot, width: photo.width, height: photo.height });
      const deferExifOrientation = Platform.OS === 'android' && metadata.shelfType === 'shelf' &&
        !isProductFrontBackCapture && capturedImages.length > 0;
      if (!deferExifOrientation) {
        nextStage('exif');
        await ensureCapturedPhotoExifOrientation(
          photo.imageUri, captureOrientation, photo.width, photo.height
        );
        if (activeCapture.current !== shot) return;
      }
      let duplicateFingerprint: string | undefined;
      if (ENABLE_SHELF_BLUR_AND_DUPLICATE_CHECKS ||
          metadata.shelfType !== 'shelf' || isProductFrontBackCapture) {
        nextStage('blurAndDuplicates');
        const references = capturedImages
          .filter(image => image.imageRole !== 'barcode')
          .map(image => ({
            uri: image.imageUri,
            fingerprint: image.captureMetadata?.duplicateFingerprint,
          }));
        if (references.length === 0 && recaptureReferenceUri) {
          references.push({ uri: recaptureReferenceUri, fingerprint: undefined });
        }
        try {
          duplicateFingerprint = await createImageFingerprint(photo.imageUri);
        } catch (error) {
          console.warn('[IR SDK][Camera] Could not check photo for duplicates', error);
          if (activeCapture.current !== shot) return;
          if (references.length > 0) {
            setError('Could not check photo. Please retake.');
            return;
          }
        }
        if (activeCapture.current !== shot) return;
        if (metadata.shelfType === 'shelf' && !isProductFrontBackCapture &&
            duplicateFingerprint && isSeverelyBlurry(duplicateFingerprint)) {
          setError('Photo looks blurry. Hold the phone steady and retake.');
          return;
        }
        if (duplicateFingerprint) {
          const latestReference = references[references.length - 1];
          for (const reference of references.reverse()) {
            // Check every shot by fingerprint, and use the model for the most
            // recent shot or the frame currently used as the overlap guide.
            if (reference === latestReference || reference.uri === overlapReference) {
              const confirmed = await verifyDuplicateMatch(photo.imageUri, reference.uri);
              if (activeCapture.current !== shot) return;
              if (confirmed === true) {
                setDuplicateMatchPercent(null);
                return;
              }
            }

            const fingerprint = reference.fingerprint ??
              await createImageFingerprint(reference.uri).catch(error => {
                console.warn('[IR SDK][Camera] Duplicate reference could not be read', error);
                return undefined;
              });
            if (activeCapture.current !== shot) return;
            if (!fingerprint) continue;
            const score = imageSimilarity(duplicateFingerprint, fingerprint);
            console.info('[IR SDK][Camera] Duplicate area comparison', {
              matchPercent: Math.round(score * 100),
              thresholdPercent: DUPLICATE_SIMILARITY_THRESHOLD * 100,
            });
            if (score < DUPLICATE_SIMILARITY_THRESHOLD) continue;
            setDuplicateMatchPercent(Math.round(score * 100));
            return;
          }
        }
      }
      if (activeCapture.current !== shot) return;
      if (Platform.OS === 'android' && metadata.shelfType === 'shelf' &&
          !isProductFrontBackCapture && capturedImages.length > 0) {
        try {
          if (overlapReference && ghostGuideDirection) {
            nextStage('overlap800');
            // Start at the live preview scale to reuse its reference features.
            const previewAspect = currentOverlap?.matches ? currentOverlap.previewAspect ?? 0 : 0;
            const result = typeof NativeIrSdk.checkSavedShelfOverlap === 'function'
              ? await NativeIrSdk.checkSavedShelfOverlap(
                overlapReference, photo.imageUri, ghostGuideDirection,
                SHELF_PANORAMA_MIN_OVERLAP_PERCENT, true, previewAspect
              )
              : await NativeIrSdk.checkShelfOverlap(
                overlapReference, photo.imageUri, ghostGuideDirection,
                SHELF_PANORAMA_MIN_OVERLAP_PERCENT, true, true
              );
            if (activeCapture.current !== shot) return;
            recordCameraEvent('saved-overlap-result', { shot, scale: 800, ...result });
            if (!result.matches) {
              recordCameraEvent('capture-rejected', { shot, reason: 'insufficient-overlap' });
              setOverlapRetake(true);
              return;
            }
          } else {
            recordCameraEvent('capture-rejected', { shot, reason: 'missing-overlap-reference-or-direction' });
            setError('Overlap check unavailable. Reopen the camera and try again.');
            return;
          }
          if (requiresStackEndOverlap && sideOverlapGuide) {
            nextStage('stackEndOverlap800');
            const sideResult = await NativeIrSdk.checkShelfOverlap(
              sideOverlapGuide.imageUri, photo.imageUri, sideOverlapGuide.direction,
              SHELF_PANORAMA_MIN_OVERLAP_PERCENT, true, true
            );
            if (activeCapture.current !== shot) return;
            recordCameraEvent('stack-end-overlap-result', { shot, ...sideResult });
            if (!sideResult.matches) {
              recordCameraEvent('capture-rejected', { shot, reason: 'stack-end-side-overlap' });
              setError('Retake the last photo with more of the previous stack visible.');
              return;
            }
          }
        } catch (validationError) {
          recordCameraEvent('saved-overlap-error', { shot, message: cameraErrorSummary(validationError) });
          if (activeCapture.current === shot) {
            setError(validationError instanceof Error
              ? validationError.message
              : 'Could not stitch this photo. Retake with more of the previous shelf visible.');
          }
          return;
        }
        if (activeCapture.current !== shot) return;
      }
      nextStage('acceptPhoto');
      if (!orientationSelected) {
        setOrientation(captureOrientation);
        if (captureOrientation === 'landscape') {
          Orientation.lockToLandscape();
        } else {
          Orientation.lockToPortrait();
        }
      }
      const captureMetadata = {
        appTimestamp,
        width: photo.width,
        height: photo.height,
        zoomLevel: 1,
        duplicateFingerprint,
        deferExifOrientation,
        landscapePitchBaseline: alignment.landscapePitchBaseline,
        direction: captureDirection,
        overlapValues: {
          left: captureDirection === 'right' ? 1 : 0,
          right: captureDirection === 'left' ? 1 : 0,
          top: captureDirection === 'down' ? 1 : 0,
          bottom: 0,
        } as const,
      };
      setImage(photo.imageUri, captureMetadata);
      saveCurrentImage({
        imageUri: photo.imageUri,
        captureMetadata,
        orientation: captureOrientation,
      });
      rejectedPhotoUri = undefined;
      accepted = true;
    } catch (captureError) {
      recordCameraEvent('capture-error', { shot, stage, message: cameraErrorSummary(captureError) });
      if (activeCapture.current !== shot) return;
      setError(
        captureError instanceof Error &&
          captureError.message.includes('orientation')
          ? captureError.message
          : 'Capture failed. Check camera availability and try again.'
      );
    } finally {
      nextStage('complete');
      const timing = { ...durations, totalMs: Math.round(performance.now() - startedAt), accepted };
      recordCameraEvent('photo-check-timing', { shot, trigger, ...timing });
      console.info('[IR SDK][Camera] Checking photo timing (ms)', timing);
      if (rejectedPhotoUri) void NativeIrSdk.deleteFile(rejectedPhotoUri).catch(() => {});
      if (activeCapture.current === shot) {
        activeCapture.current = null;
        setBusy(false);
      }
    }
  };

  // One initial shot and up to two retries for the same reference and direction.
  const automaticCaptureAttempts = useRef({ key: '', count: 0 });
  const automaticCaptureKey = needsLiveOverlap && overlapReference && ghostGuideDirection
    ? JSON.stringify([capturedImages.length, overlapReference, ghostGuideDirection])
    : undefined;
  const automaticCaptureLimitReached = automaticCaptureAttempts.current.key === automaticCaptureKey &&
    automaticCaptureAttempts.current.count >= 3;
  const readyForAutomaticCapture = Boolean(automaticCaptureKey) &&
    !showUndoDialog && !captureDisabled && overlapMatches === true &&
    duplicateMatchPercent === undefined && !activeCapture.current &&
    AppState.currentState === 'active' && !automaticCaptureLimitReached;

  useEffect(() => {
    if (!readyForAutomaticCapture || !automaticCaptureKey || activeCapture.current) return;

    if (automaticCaptureAttempts.current.key !== automaticCaptureKey) {
      automaticCaptureAttempts.current = { key: automaticCaptureKey, count: 0 };
    }
    if (automaticCaptureAttempts.current.count >= 3) return;

    automaticCaptureAttempts.current.count += 1;
    void capture('auto');
  }, [readyForAutomaticCapture, automaticCaptureKey, capture]);

  const closeCamera = () => {
    if (onClose) {
      onClose();
    } else {
      Orientation.unlockAllOrientations();
      goToStep('camera');
    }
  };

  const uploadImages = async () => {
    console.info('[IR SDK][Camera] Upload pressed', {
      capturedImageCount: capturedImages.length,
      requiredImageCount,
      hasFinishHandler: Boolean(onFinish),
      captureMode: metadata.captureMode || 'standard',
    });
    if (!canUpload || !onFinish) {
      setError(
        !canUpload
          ? isProductFrontBackCapture && !hasBarcodeImage
            ? 'Barcode photo is missing. Scan the product barcode again.'
            : isProductFrontBackCapture && hasFacingImage
              ? 'Capture the gramage photo before uploading.'
              : 'Capture the product facing image before uploading.'
          : 'Upload handler is unavailable.'
      );
      return;
    }
    try {
      setError(undefined);
      setUploading(true);
      await onFinish();
      console.info('[IR SDK][Camera] Upload flow completed');
    } catch (uploadError) {
      console.error('[IR SDK][Camera] Upload flow failed', uploadError);
      setError(
        uploadError instanceof Error
          ? uploadError.message
          : 'Unable to upload images. Please retry.'
      );
    } finally {
      setUploading(false);
    }
  };

  const showTiltWarning = excessiveTilt && !wrongOrientation && !busy;
  const overlapHint = currentOverlap?.hint === 'Ready to capture' && !readyForAutomaticCapture
    ? automaticCaptureLimitReached
      ? 'Tap the shutter to retake'
      : 'Tap the shutter to capture'
    : currentOverlap?.hint;
  const instruction =
    (showTiltWarning ? 'Phone tilted. Hold it upright to capture.' : undefined) ??
    error ??
    (busy ? 'Checking photo…' : undefined) ??
    (needsLiveOverlap && !canCheckOverlap ? 'Live overlap check unavailable. Reopen the camera.' : undefined) ??
    (overlapReference && !wrongOrientation && !directionRequired
      ? (overlapRetake && !overlapMatches && !currentOverlap
        ? 'Retake: keep more of the previous shelf in the guide'
        : overlapHint ?? 'Checking overlap…')
      : undefined) ??
    (!hasRequestedCamera && device
      ? 'Rear camera unavailable — using the available camera.'
      : undefined);

  const cameraPreview =
    hasPermission && device && loadedCompatibilityKey === compatibilityKey ? (
      <Camera
        key={`${device.id}-${cameraAttempt}-${qualityPrioritization}`}
        ref={camera}
        style={[
          StyleSheet.absoluteFill,
          isLandscape && { right: landscapeCameraRight },
        ]}
        device={device}
        implementationMode="compatible"
        onLayout={({ nativeEvent: { layout } }) => {
          setCameraViewport((current) =>
            current?.landscape === isLandscape &&
            current.width === layout.width &&
            current.height === layout.height
              ? current
              : {
                  width: layout.width,
                  height: layout.height,
                  landscape: isLandscape,
                }
          );
        }}
        outputs={outputs}
        isActive={cameraInForeground && !uploading}
        onPreviewStarted={() => {
          setLivePreviewResolution(camera.current?.previewResolution);
          recordCameraEvent('preview-started');
          setError(undefined);
          setCameraReady(true);
        }}
        onPreviewStopped={() => {
          recordCameraEvent('preview-stopped');
          setCameraReady(false);
        }}
        torchMode={cameraReady && canUseFlash && device.hasTorch ? flash : undefined}
        onError={(cameraError) => {
          recordCameraEvent('camera-error', {
            message: cameraErrorSummary(cameraError),
            code: 'code' in cameraError ? cameraError.code : undefined,
            cause: 'cause' in cameraError ? cameraErrorSummary(cameraError.cause) : undefined,
          });
          const message = cameraError.message;
          if (message.includes('Camera is not active') &&
              (message.includes('TorchControl') || message.includes('setTorchMode'))) {
            return;
          }
          setCameraReady(false);
          if (Platform.OS === 'android' && message.includes('stream configuration') &&
              qualityPrioritization === 'speed') {
            if (!retryPending.current) {
              retryPending.current = true;
              recordCameraEvent('retry-balanced-capture');
              setError('Restarting camera…');
              if (compatibilityKey) {
                void AsyncStorage.setItem(compatibilityKey, 'true').catch(storageError =>
                  console.warn('[IR SDK][Camera] Could not save compatibility mode', storageError)
                );
              }
              retryTimer.current = setTimeout(() => {
                setBalancedFallback(true);
                retryPending.current = false;
              }, 500);
            }
            return;
          }
          if (Platform.OS === 'android' &&
              message.includes('stream configuration') && cameraAttempt < 2) {
            if (!retryPending.current) {
              retryPending.current = true;
              recordCameraEvent('retry-lower-resolution', { nextAttempt: cameraAttempt + 1 });
              setError('Restarting camera…');
              retryTimer.current = setTimeout(() => {
                setCameraAttempt(attempt => Math.min(attempt + 1, 2));
                retryPending.current = false;
              }, 500);
            }
            return;
          }
          setError('Camera could not start. Close the camera and open it again.');
          console.warn('[IR SDK][Camera]', cameraError);
        }}
        resizeMode={isLandscape ? 'contain' : 'cover'}
      />
    ) : (
      <View style={styles.permission}>
        <Text style={styles.permissionText}>
          {hasPermission
            ? 'No camera is available on this device.'
            : 'Camera access is required.'}
        </Text>
        {!hasPermission && (
          <ActionButton label="Allow camera" onPress={requestPermission} />
        )}
      </View>
    );

  const sharingCameraReport = useRef(false);
  const shareCameraReport = async () => {
    if (sharingCameraReport.current) return;
    sharingCameraReport.current = true;
    const message = JSON.stringify({
      report: 'IR SDK camera diagnostics',
      generatedAt: new Date().toISOString(),
      platform: Platform.OS,
      platformVersion: Platform.Version,
      appState: AppState.currentState,
      captureOrientation,
      captureDirection,
      cameraReady,
      photoCount: capturedImages.length,
      ghostPercent,
      minOverlapPercent: SHELF_PANORAMA_MIN_OVERLAP_PERCENT,
      maxLiveOverlapPercent: SHELF_MAX_LIVE_OVERLAP_PERCENT,
      minAutoCaptureOverlapPercent: MIN_AUTO_CAPTURE_OVERLAP_PERCENT,
      shelfBlurAndDuplicateChecks: ENABLE_SHELF_BLUR_AND_DUPLICATE_CHECKS,
      events: cameraEvents.current,
      recentLiveChecks: recentLiveChecks.current,
    }, null, 2);
    try {
      await NativeIrSdk.shareCameraLogs(message);
    } catch (shareError) {
      const reason = cameraErrorSummary(shareError);
      recordCameraEvent('diagnostics-share-error', reason);
      try {
        await Share.share({ message: JSON.stringify({
          report: 'IR SDK camera diagnostics',
          attachmentError: reason,
          diagnostics: JSON.parse(message),
        }, null, 2) });
      } catch (fallbackError) {
        recordCameraEvent('diagnostics-text-share-error', cameraErrorSummary(fallbackError));
        setError(`Could not share camera diagnostics. ${reason.slice(0, 140)}`);
      }
    } finally {
      sharingCameraReport.current = false;
    }
  };
  const cameraReportButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Share camera logs"
      onPress={() => void shareCameraReport()}
      style={[styles.reportButton, {
        left: insets.left + 12,
        top: isLandscape ? insets.top + 72 : Math.max(insets.top, 20) + 76,
      }]}
    >
      <Text style={styles.reportButtonText}>Share camera logs</Text>
    </Pressable>
  );

  const duplicatePhotoPopup = duplicateMatchPercent !== undefined && (
    <View
      style={[styles.orientationScrim, styles.duplicatePhotoScrim]}
      accessibilityViewIsModal
    >
      <View style={styles.orientationDialog}>
        <View style={styles.warningIconWrap} accessible={false}>
          <Text style={styles.warningIcon}>!</Text>
        </View>
        <Text accessibilityRole="header" style={styles.warningTitle}>
          Duplicate photo
        </Text>
        <Text style={styles.duplicateMatch}>
          {duplicateMatchPercent === null ? 'Visual match' : `${duplicateMatchPercent}% match`}
        </Text>
        <Text style={styles.warningBody}>
          This photo repeats part of a previous capture. Move the camera to
          include more of the shelf, then retake.
        </Text>
        <View style={styles.duplicateRetake}>
          <ActionButton label="Retake" onPress={() => setDuplicateMatchPercent(undefined)} />
        </View>
      </View>
    </View>
  );

  const undoButton = undoLastCapture && (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Delete last captured photo"
      disabled={busy || uploading}
      style={[
        styles.landscapeClose,
        styles.undoButton,
        !isLandscape && styles.portraitUndoButton,
        (busy || uploading) && styles.disabled,
      ]}
      onPress={() => {
        if (activeCapture.current || uploading) return;
        setShowUndoDialog(true);
      }}
    >
      <View pointerEvents="none" style={[styles.undoIcon, !isLandscape && styles.portraitUndoIcon]}>
        <View style={styles.undoCurve} />
        <View style={styles.undoArrowhead} />
      </View>
    </Pressable>
  );

  const deletePhotoDialog = (
    <DeletePhotoDialog
      visible={showUndoDialog}
      photoUri={capturedImages[capturedImages.length - 1]?.imageUri}
      onShareLogs={() => void shareCameraReport()}
      onCancel={() => setShowUndoDialog(false)}
      onDelete={() => {
        setShowUndoDialog(false);
        if (!activeCapture.current && !uploading) undoLastCapture?.();
      }}
    />
  );

  if (isLandscape) {
    return (
      <View style={styles.landscapePage}>
        {cameraPreview}
        {overlapGuide}
        {overlapBadge}
        <Animated.View pointerEvents="none" style={[styles.captureFlash, {
          left: landscapeVisiblePreviewLeft,
          top: landscapePreviewTop,
          width: landscapeVisiblePreviewWidth,
          height: landscapePreviewHeight,
          opacity: captureFlash,
        }]} />
        {(showOverlapFailure || showAlignedBorder) && (
          <View pointerEvents="none" style={[styles.tiltPreviewBorder, showAlignedBorder && styles.alignedPreviewBorder, {
            left: landscapeVisiblePreviewLeft,
            top: landscapePreviewTop,
            width: landscapeVisiblePreviewWidth,
            height: landscapePreviewHeight,
          }]} />
        )}
        <CameraOverlay
          alignment={alignment}
          showLevel={true}
          orientation={captureOrientation}
          showDirections={Boolean(previousImageUri) && !isProductFrontBackCapture}
          selectedDirection={captureDirection}
          flowLocked={captureFlowLocked}
          onDirectionPress={(direction) => {
            if (!activeCapture.current) setCaptureDirection(direction);
          }}
          gridBounds={{
            left: landscapeVisiblePreviewLeft,
            top: landscapePreviewTop,
            width: landscapeVisiblePreviewWidth,
            height: landscapePreviewHeight,
          }}
        />
        {!!metadata.barcode && (
          <View
            pointerEvents="none"
            style={[styles.barcodeBadge, styles.landscapeBarcodeBadge, { top: 16 + insets.top }]}
          >
            <Text style={styles.barcodeLabel}>BARCODE</Text>
            <Text style={styles.barcodeValue}>{metadata.barcode}</Text>
            {!!captureGuide && <Text style={styles.captureGuideText}>{captureGuide}</Text>}
          </View>
        )}

        <View
          style={[
            styles.landscapeTopBar,
            { top: 16 + insets.top, left: 18 + insets.left },
          ]}
        >
          <Pressable
            accessibilityLabel="Close camera"
            onPress={closeCamera}
            style={styles.landscapeClose}
          >
            <Text style={styles.landscapeCloseText}>×</Text>
          </Pressable>
          <Pressable
            accessibilityLabel="Toggle flash"
            disabled={!cameraReady || !canUseFlash}
            onPress={toggleFlash}
            style={[styles.landscapeFlash, (!cameraReady || !canUseFlash) && styles.disabled]}
          >
            <Text style={styles.landscapeFlashIcon}>ϟ</Text>
            <Text style={styles.landscapeFlashMode}>
              {flash === 'on' ? 'ON' : 'OFF'}
            </Text>
          </Pressable>
        </View>

        {!!instruction && (
          <View pointerEvents="none" style={{
            position: 'absolute',
            left: landscapeVisiblePreviewLeft,
            top: landscapePreviewTop,
            width: landscapeVisiblePreviewWidth,
            height: landscapePreviewHeight,
            justifyContent: 'center',
          }}>
            <Text numberOfLines={2} style={[styles.landscapeInstruction, {
              position: 'relative',
              bottom: 0,
              maxWidth: '80%',
            }]}>
              {instruction}
            </Text>
          </View>
        )}

        <View
          style={[
            styles.landscapeControls,
            {
              right: landscapeControlsRight,
              top: insets.top,
              bottom: insets.bottom,
            },
          ]}
        >
          {undoButton || <View style={styles.landscapeUndoSlot} />}
          <Pressable
            disabled={captureDisabled}
            accessibilityLabel="Capture photo"
            onPress={() => void capture()}
            style={[
              styles.landscapeShutterRing,
              captureDisabled && styles.disabled,
            ]}
          >
            <View style={styles.landscapeShutter}>
              {busy && <ActivityIndicator color="#168fbe" />}
            </View>
          </Pressable>
          {capturedImages.length > 0 ? (
            <Pressable
              accessibilityLabel={`View ${capturedImages.length} captured images`}
              onPress={() => {
                if (!activeCapture.current) goToStep('review');
              }}
              style={[styles.galleryButton, styles.landscapeGalleryButton]}
            >
              <Image
                source={{
                  uri: capturedImages[capturedImages.length - 1]?.imageUri,
                }}
                style={styles.galleryThumbnail}
              />
              <View style={styles.galleryCount}>
                <Text style={styles.galleryCountText}>
                  {capturedImages.length}
                </Text>
              </View>
            </Pressable>
          ) : (
            <View style={styles.landscapeSideControl} />
          )}
          {canUpload && onFinish ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Upload ${capturedImages.length} captured images`}
              accessibilityState={{ busy: uploading, disabled: uploading || busy }}
              disabled={uploading || busy}
              hitSlop={12}
              onPress={uploadImages}
              style={({ pressed }) => [
                styles.cameraUploadButton,
                styles.landscapeUploadButton,
                pressed && styles.uploadPressed,
                (uploading || busy) && styles.disabled,
              ]}
            >
              {uploading ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <UploadIcon />
              )}
            </Pressable>
          ) : (
            <View style={styles.landscapeSideControl} />
          )}
        </View>

        {wrongOrientation && (
          <View style={styles.orientationScrim}>
            <View style={styles.orientationDialog}>
              <View style={styles.warningIconWrap}>
                <Text style={styles.warningIcon}>↻</Text>
              </View>
              <Text style={styles.warningEyebrow}>ORIENTATION REQUIRED</Text>
              <Text style={styles.warningTitle}>Wrong Device Orientation</Text>
              <Text style={styles.warningBody}>
                Please hold your phone in landscape mode before capturing an
                image.
              </Text>
              <View style={styles.modeBadge}>
                <Text style={styles.modeBadgeText}>
                  Landscape Mode Required
                </Text>
              </View>
            </View>
          </View>
        )}
        {cameraReportButton}
        {duplicatePhotoPopup}
        {deletePhotoDialog}
      </View>
    );
  }

  return (
    <View style={styles.page}>
      <View style={styles.header}>
        <View style={styles.portraitUndoSlot}>{undoButton}</View>
        <Pressable
          accessibilityLabel="Toggle flash"
          disabled={!cameraReady || !canUseFlash}
          onPress={toggleFlash}
          style={[styles.headerAction, (!cameraReady || !canUseFlash) && styles.disabled]}
        >
          <Text style={styles.headerFlash}>ϟ</Text>
          <Text style={styles.headerFlashMode}>
            {flash === 'on' ? 'ON' : 'OFF'}
          </Text>
        </Pressable>
        <Pressable
          accessibilityLabel="Close camera"
          onPress={closeCamera}
          style={styles.headerAction}
        >
          <Text style={styles.closeText}>×</Text>
        </Pressable>
      </View>
      <View style={styles.preview}>
        {cameraPreview}
        {overlapGuide}
        {overlapBadge}
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.captureFlash, { opacity: captureFlash }]} />
        {(showOverlapFailure || showAlignedBorder) && (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.tiltPreviewBorder, showAlignedBorder && styles.alignedPreviewBorder]} />
        )}
        <CameraOverlay
          alignment={alignment}
          showLevel={true}
          orientation={captureOrientation}
          showDirections={Boolean(previousImageUri) && !isProductFrontBackCapture}
          selectedDirection={captureDirection}
          flowLocked={captureFlowLocked}
          onDirectionPress={(direction) => {
            if (!activeCapture.current) setCaptureDirection(direction);
          }}
        />
        {!!metadata.barcode && (
          <View pointerEvents="none" style={styles.barcodeBadge}>
            <Text style={styles.barcodeLabel}>BARCODE</Text>
            <Text style={styles.barcodeValue}>{metadata.barcode}</Text>
            {!!captureGuide && <Text style={styles.captureGuideText}>{captureGuide}</Text>}
          </View>
        )}
        {!!instruction && (
          <View pointerEvents="none" style={styles.centeredTiltWarning}>
            <Text numberOfLines={2} style={styles.centeredTiltText}>{instruction}</Text>
          </View>
        )}
      </View>
      <View
        style={[
          styles.controls,
          {
            height: 135 + insets.bottom,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        {capturedImages.length > 0 ? (
          <Pressable
            accessibilityLabel={`View ${capturedImages.length} captured images`}
            onPress={() => {
                if (!activeCapture.current) goToStep('review');
              }}
            style={styles.galleryButton}
          >
            <Image
              source={{
                uri: capturedImages[capturedImages.length - 1]?.imageUri,
              }}
              style={styles.galleryThumbnail}
            />
            <View style={styles.galleryCount}>
              <Text style={styles.galleryCountText}>
                {capturedImages.length}
              </Text>
            </View>
          </Pressable>
        ) : (
          <View style={styles.sideControl} />
        )}
        <View style={styles.captureColumn}>
          <Pressable
            disabled={captureDisabled}
            accessibilityLabel="Capture photo"
            onPress={() => void capture()}
            style={[
              styles.shutterRing,
              captureDisabled && styles.disabled,
            ]}
          >
            <View style={styles.shutter}>
              {busy && <ActivityIndicator color="#111" />}
            </View>
          </Pressable>
        </View>
        {canUpload && onFinish ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Upload ${capturedImages.length} captured images`}
            accessibilityState={{ busy: uploading, disabled: uploading || busy }}
            disabled={uploading || busy}
            hitSlop={12}
            onPress={uploadImages}
            style={({ pressed }) => [
              styles.cameraUploadButton,
              pressed && styles.uploadPressed,
              (uploading || busy) && styles.disabled,
            ]}
          >
            {uploading ? (
              <ActivityIndicator color="#fff" size="small" />
            ) : (
              <UploadIcon />
            )}
          </Pressable>
        ) : (
          <View style={styles.sideControl} />
        )}
      </View>

      {wrongOrientation && (
        <View style={styles.orientationScrim}>
          <View style={styles.orientationDialog}>
            <View style={styles.warningIconWrap}>
              <Text style={styles.warningIcon}>↻</Text>
            </View>
            <Text style={styles.warningEyebrow}>ORIENTATION REQUIRED</Text>
            <Text style={styles.warningTitle}>Wrong Device Orientation</Text>
            <Text style={styles.warningBody}>
              Please hold your phone in {orientation} mode before capturing an
              image.
            </Text>
            <View style={styles.modeBadge}>
              <Text style={styles.modeBadgeText}>
                {orientation === 'landscape'
                  ? 'Landscape Mode Required'
                  : 'Portrait Mode Required'}
              </Text>
            </View>
          </View>
        </View>
      )}
      {cameraReportButton}
      {duplicatePhotoPopup}
      {deletePhotoDialog}
    </View>
  );
}

function UploadIcon() {
  return (
    <View pointerEvents="none" style={styles.uploadIcon}>
      <View style={styles.uploadArrowhead} />
      <View style={styles.uploadArrowStem} />
      <View style={styles.uploadTray} />
    </View>
  );
}

const styles = StyleSheet.create({
  captureFlash: { position: 'absolute', backgroundColor: '#fff' },
  tiltPreviewBorder: {
    position: 'absolute',
    borderWidth: 2,
    borderRadius: 10,
    borderColor: '#ff7474',
  },
  alignedPreviewBorder: { borderColor: '#a4f5b6' },
  page: { flex: 1, backgroundColor: '#000', paddingTop: 20 },
  header: {
    height: 72,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  portraitUndoSlot: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  portraitUndoButton: {
    width: 48,
    height: 48,
    borderRadius: 12,
    backgroundColor: 'transparent',
    borderWidth: 0,
  },
  portraitUndoIcon: { transform: [{ scale: 0.8 }] },
  landscapeUndoSlot: { width: 54, height: 54 },
  undoButton: {
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: '#243442',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
  },
  undoIcon: { width: 30, height: 30 },
  undoCurve: {
    position: 'absolute',
    top: 10,
    left: 6,
    width: 20,
    height: 14,
    borderColor: '#fff',
    borderWidth: 2.5,
    borderLeftWidth: 0,
    borderTopRightRadius: 7,
    borderBottomRightRadius: 7,
  },
  undoArrowhead: {
    position: 'absolute',
    top: 6,
    left: 6,
    width: 10,
    height: 10,
    borderLeftWidth: 2.5,
    borderBottomWidth: 2.5,
    borderColor: '#fff',
    transform: [{ rotate: '45deg' }],
  },
  headerAction: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerFlash: {
    color: '#fff',
    fontSize: 31,
    fontWeight: '800',
    lineHeight: 32,
  },
  headerFlashMode: {
    position: 'absolute',
    right: -3,
    top: 8,
    color: '#fff',
    fontSize: 10,
    fontWeight: '800',
  },
  closeText: { color: '#fff', fontSize: 50, fontWeight: '200', lineHeight: 50 },
  preview: { flex: 1, overflow: 'hidden', minHeight: 360 },
  barcodeBadge: {
    position: 'absolute',
    top: 14,
    alignSelf: 'center',
    zIndex: 16,
    elevation: 16,
    minWidth: 180,
    maxWidth: '72%',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: 'rgba(0, 0, 0, 0.68)',
    alignItems: 'center',
  },
  landscapeBarcodeBadge: {
    left: '38%',
    right: '38%',
    maxWidth: undefined,
  },
  barcodeLabel: {
    color: '#b7dff0',
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 1.2,
  },
  barcodeValue: {
    color: '#fff',
    fontSize: 17,
    fontWeight: '800',
    letterSpacing: 1,
    marginTop: 1,
  },
  captureGuideText: {
    color: '#ffe66d',
    fontSize: 12,
    fontWeight: '800',
    marginTop: 4,
    textAlign: 'center',
  },
  overlapGuide: {
    position: 'absolute',
    overflow: 'hidden',
    zIndex: 2,
  },
  landscapeOverlapClip: {
    position: 'absolute',
    overflow: 'hidden',
    zIndex: 2,
  },
  overlapGuideImage: {
    position: 'absolute',
    opacity: 0.7,
  },
  overlapGuideBoundaryRight: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    width: 2,
    backgroundColor: 'rgba(255, 213, 0, 0.95)',
  },
  overlapGuideBoundaryLeft: {
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    width: 2,
    backgroundColor: 'rgba(255, 213, 0, 0.95)',
  },
  overlapGuideBoundaryBottom: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 2,
    backgroundColor: 'rgba(255, 213, 0, 0.95)',
  },
  overlapGuideLabel: {
    position: 'absolute',
    top: 18,
    left: 8,
    right: 8,
  },
  overlapGuideLabelText: {
    color: '#FFE45C',
    fontSize: 10,
    fontWeight: '800',
    textAlign: 'center',
  },
  permission: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
    padding: 30,
    backgroundColor: '#1f1a25',
  },
  permissionText: { color: '#fff', fontSize: 17 },
  tiltAlert: {
    position: 'absolute',
    zIndex: 5,
    top: 82,
    alignSelf: 'center',
    maxWidth: '78%',
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    paddingHorizontal: 15,
    paddingVertical: 11,
    backgroundColor: '#e4003b',
    borderRadius: 12,
  },
  tiltIcon: { fontSize: 20 },
  tiltText: { color: '#fff', fontSize: 15, fontWeight: '600', flexShrink: 1 },
  controls: {
    height: 135,
    paddingHorizontal: 28,
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
    zIndex: 30,
    elevation: 30,
  },
  captureColumn: { alignItems: 'center' },
  shutterRing: {
    height: 76,
    width: 76,
    borderRadius: 38,
    borderWidth: 4,
    borderColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutter: {
    height: 62,
    width: 62,
    borderRadius: 31,
    backgroundColor: '#fff',
    justifyContent: 'center',
    alignItems: 'center',
  },
  disabled: { opacity: 0.4 },
  sideControl: {
    width: 52,
    height: 52,
    alignItems: 'center',
    justifyContent: 'center',
  },
  galleryButton: {
    width: 58,
    height: 58,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: '#fff',
    overflow: 'visible',
    backgroundColor: '#222',
  },
  galleryThumbnail: { width: '100%', height: '100%', borderRadius: 10 },
  galleryCount: {
    position: 'absolute',
    right: -8,
    top: -8,
    minWidth: 24,
    height: 24,
    borderRadius: 12,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#168fbe',
  },
  galleryCountText: { color: '#fff', fontSize: 12, fontWeight: '900' },
  cameraUploadButton: {
    width: 62,
    height: 62,
    borderRadius: 18,
    backgroundColor: '#087ca8',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,.35)',
    elevation: 4,
    shadowColor: '#0878a9',
    shadowOpacity: 0.3,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
  },
  uploadPressed: { backgroundColor: '#065d80', transform: [{ scale: 0.96 }] },
  uploadIcon: { width: 24, height: 24 },
  uploadArrowhead: {
    position: 'absolute', top: 4, left: 8, width: 8, height: 8,
    borderColor: '#fff', borderTopWidth: 2, borderLeftWidth: 2,
    transform: [{ rotate: '45deg' }],
  },
  uploadArrowStem: {
    position: 'absolute', top: 4, left: 11, width: 2, height: 12,
    backgroundColor: '#fff', borderRadius: 1,
  },
  uploadTray: {
    position: 'absolute', left: 2, right: 2, bottom: 2, height: 8,
    borderWidth: 2, borderTopWidth: 0, borderColor: '#fff',
    borderBottomLeftRadius: 3, borderBottomRightRadius: 3,
  },
  orientationScrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(4,15,24,.78)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    zIndex: 20,
  },
  reportButton: {
    // Keep the report reachable above camera controls and orientation warnings.
    position: 'absolute',
    zIndex: 45,
    elevation: 45,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 10,
    borderRadius: 14,
    backgroundColor: '#233543',
  },
  reportButtonText: { color: '#fff', fontSize: 12 },
  duplicatePhotoScrim: { zIndex: 40, elevation: 40 },
  duplicateMatch: {
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: '#fff3df',
    color: '#874900',
    fontSize: 12,
    fontWeight: '800',
  },
  duplicateRetake: { marginTop: 14, width: '100%' },
  orientationDialog: {
    backgroundColor: '#fff',
    borderRadius: 20,
    width: '78%',
    maxWidth: 340,
    paddingHorizontal: 20,
    paddingVertical: 16,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,.7)',
    elevation: 12,
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
  },
  warningIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#fff3df',
    borderWidth: 1,
    borderColor: '#ffd393',
    alignItems: 'center',
    justifyContent: 'center',
  },
  warningIcon: {
    fontSize: 29,
    lineHeight: 32,
    fontWeight: '700',
    color: '#ef8b00',
  },
  warningEyebrow: {
    marginTop: 9,
    color: '#168fbe',
    fontSize: 9,
    lineHeight: 12,
    fontWeight: '900',
    letterSpacing: 1.5,
  },
  warningTitle: {
    fontSize: 18,
    lineHeight: 23,
    fontWeight: '900',
    color: '#15384a',
    marginTop: 5,
    textAlign: 'center',
  },
  warningBody: {
    fontSize: 13,
    lineHeight: 18,
    color: '#5c6f79',
    textAlign: 'center',
    marginTop: 7,
    maxWidth: 290,
  },
  modeBadge: {
    marginTop: 12,
    borderRadius: 15,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: '#168fbe',
  },
  modeBadgeText: {
    color: '#fff',
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '900',
  },
  landscapePage: { flex: 1, backgroundColor: '#000', overflow: 'hidden' },
  landscapeTopBar: {
    position: 'absolute',
    left: 18,
    top: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  landscapeClose: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: 'rgba(0,0,0,.62)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  landscapeCloseText: {
    color: '#fff',
    fontSize: 34,
    fontWeight: '300',
    lineHeight: 36,
  },
  overlapBadge: {
    position: 'absolute',
    left: 8,
    top: '66%',
    backgroundColor: 'rgba(0,0,0,.72)',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  overlapBadgeText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  centeredTiltWarning: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'center',
    alignItems: 'center',
  },
  centeredTiltText: {
    maxWidth: '80%',
    color: '#fff',
    backgroundColor: 'rgba(0,0,0,.62)',
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 14,
    textAlign: 'center',
  },
  landscapeInstruction: {
    position: 'absolute',
    alignSelf: 'center',
    bottom: 20,
    maxWidth: '55%',
    color: '#fff',
    backgroundColor: 'rgba(0,0,0,.62)',
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 14,
    textAlign: 'center',
  },
  landscapeControls: {
    position: 'absolute',
    right: 20,
    top: 0,
    bottom: 0,
    width: 76,
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingVertical: 18,
    zIndex: 30,
    elevation: 30,
  },
  landscapeFlash: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(0,0,0,.62)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  landscapeFlashIcon: {
    color: '#fff',
    fontSize: 25,
    fontWeight: '800',
    lineHeight: 27,
  },
  landscapeFlashMode: {
    position: 'absolute',
    right: 2,
    top: 5,
    color: '#fff',
    fontSize: 8,
    fontWeight: '900',
  },
  landscapeShutterRing: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: 4,
    borderColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,.18)',
  },
  landscapeShutter: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  landscapeGalleryButton: { width: 50, height: 50, borderRadius: 10 },
  landscapeUploadButton: { width: 54, height: 54, borderRadius: 15 },
  landscapeSideControl: { width: 50, height: 50 },
});
