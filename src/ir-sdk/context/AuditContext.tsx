import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AuditMetadata,
  BlurResult,
  CaptureOrientation,
  CropRect,
  UploadStatus,
} from '../types/audit';

export type AuditStep = 'orientation' | 'camera' | 'crop' | 'blur' | 'review';
export type CaptureDirection = 'left' | 'right' | 'down';
export type AuditImageRole = 'facing' | 'barcode' | 'additional';
export type CapturePosition = [column: number, row: number, direction: 0 | 1 | 2 | 3];
export type CaptureOverlapValues = {
  left: 0 | 1;
  right: 0 | 1;
  top: 0 | 1;
  bottom: 0 | 1;
};
type CapturePattern = 'horizontal-continuous' | 'down-grid';

export type AuditResult = {
  imageUri: string;
  orientation: CaptureOrientation;
  crop?: CropRect;
  blur?: BlurResult;
  imageRole?: AuditImageRole;
  captureMetadata?: {
    appTimestamp: string;
    width: number;
    height: number;
    zoomLevel: number;
    duplicateFingerprint?: string;
    deferExifOrientation?: boolean;
    landscapePitchBaseline?: number;
    direction?: CaptureDirection;
    position?: CapturePosition;
    overlapValues?: CaptureOverlapValues;
  };
  metadata: AuditMetadata;
};

export type CapturedPhotoMetadata = NonNullable<AuditResult['captureMetadata']>;

export type CaptureProgress = {
  images: AuditResult[];
  orientation: CaptureOrientation;
  captureDirection?: CaptureDirection;
  sideDirection?: Extract<CaptureDirection, 'left' | 'right'>;
  capturePattern?: CapturePattern;
  initialDownImageCount: number;
  columnDownImageCount: number;
  downImagesPerColumn?: number;
  currentStackImageUris: string[];
  previousStackImageUris: string[];
};

export type AuditSDKConfig = {
  metadata?: Partial<AuditMetadata>;
  initialCapturedImages?: AuditResult[];
  initialOrientation?: CaptureOrientation;
  initialCaptureProgress?: CaptureProgress;
  recaptureReferenceUri?: string;
  enableOrientationGyroValidation?: boolean;
  uploadUrl?: string;
  onComplete?: (result: AuditResult) => void;
  onImageCaptured?: (imageUri: string) => void;
  onFinish?: (progress: CaptureProgress) => void | Promise<void>;
  onClose?: () => void;
  showOverlapGuide?: boolean;
  overlapGuidePercent?: number;
};

type AuditState = {
  step: AuditStep;
  orientation: CaptureOrientation;
  orientationSelected: boolean;
  imageUri?: string;
  captureMetadata?: CapturedPhotoMetadata;
  crop?: CropRect;
  blur?: BlurResult;
  metadata: AuditMetadata;
  uploadStatus: UploadStatus;
  uploadProgress: number;
  error?: string;
};

type AuditContextValue = AuditState & {
  capturedImages: AuditResult[];
  undoLastCapture?: () => void;
  resumedImageCount: number;
  captureDirection?: CaptureDirection;
  captureFlowLocked: boolean;
  overlapGuideImageUri?: string;
  recaptureReferenceUri?: string;
  enableOrientationGyroValidation: boolean;
  requiresStackEndOverlap: boolean;
  sideOverlapGuide?: { imageUri: string; direction: 'left' | 'right' };
  uploadUrl: string;
  setOrientation: (orientation: CaptureOrientation) => void;
  setCaptureDirection: (direction: CaptureDirection) => void;
  setImage: (uri: string, captureMetadata?: CapturedPhotoMetadata) => void;
  replaceImage: (uri: string) => void;
  setCrop: (crop: CropRect) => void;
  setBlur: (blur: BlurResult) => void;
  setUpload: (payload: {
    status: UploadStatus;
    progress?: number;
    error?: string;
  }) => void;
  resetAudit: () => void;
  saveCurrentImage: (overrides?: Partial<AuditResult>) => void;
  goToStep: (step: AuditStep) => void;
  onComplete?: (result: AuditResult) => void;
  onFinish?: () => void | Promise<void>;
  onClose?: () => void;
  showOverlapGuide: boolean;
  overlapGuidePercent: number;
};

const defaultMetadata: AuditMetadata = {
  storeName: 'ABRL SM Ayyappa Nagar Bangalore',
  shelfType: 'Primary Shelf · Female Skin Care',
  imageCounter: 1,
};

const AuditContext = createContext<AuditContextValue | null>(null);

export function AuditProvider({
  children,
  metadata,
  initialCapturedImages,
  initialOrientation,
  initialCaptureProgress,
  recaptureReferenceUri,
  enableOrientationGyroValidation = false,
  uploadUrl = 'https://example.com/api/shelf-audits',
  onComplete,
  onImageCaptured,
  onFinish,
  onClose,
  showOverlapGuide = false,
  overlapGuidePercent = 30,
}: AuditSDKConfig & { children: ReactNode }) {
  const [state, setState] = useState<AuditState>({
    step: 'camera',
    orientation: initialCaptureProgress?.orientation ?? initialOrientation ?? 'portrait',
    orientationSelected: Boolean(initialCaptureProgress || initialOrientation),
    metadata: {
      ...defaultMetadata,
      ...metadata,
      ...(initialCaptureProgress
        ? { imageCounter: initialCaptureProgress.images.length + 1 }
        : {}),
    },
    uploadStatus: 'idle',
    uploadProgress: 0,
  });
  const [capturedImages, setCapturedImages] = useState<AuditResult[]>(
    () => initialCaptureProgress?.images ?? initialCapturedImages ?? []
  );
  const captureUndoHistory = useRef<Array<() => void>>([]);
  const [captureDirection, setCaptureDirection] = useState(initialCaptureProgress?.captureDirection);
  const [sideDirection, setSideDirection] =
    useState(initialCaptureProgress?.sideDirection);
  const [capturePattern, setCapturePattern] = useState(initialCaptureProgress?.capturePattern);
  const [initialDownImageCount, setInitialDownImageCount] = useState(initialCaptureProgress?.initialDownImageCount ?? 0);
  const [columnDownImageCount, setColumnDownImageCount] = useState(initialCaptureProgress?.columnDownImageCount ?? 0);
  const [downImagesPerColumn, setDownImagesPerColumn] = useState(initialCaptureProgress?.downImagesPerColumn);
  const [currentStackImageUris, setCurrentStackImageUris] = useState(initialCaptureProgress?.currentStackImageUris ?? []);
  const [previousStackImageUris, setPreviousStackImageUris] = useState(initialCaptureProgress?.previousStackImageUris ?? []);

  const needsFirstDownImage =
    capturePattern === 'down-grid' && initialDownImageCount === 0;

  const selectCaptureDirection = useCallback(
    (direction: CaptureDirection) => {
      // Once horizontal traversal starts, direction changes are automatic
      // until the session is uploaded.
      if (sideDirection || (needsFirstDownImage && direction !== 'down')) {
        return;
      }

      const selectedPattern =
        capturePattern ??
        (direction === 'down' ? 'down-grid' : 'horizontal-continuous');
      if (!capturePattern) {
        setCapturePattern(selectedPattern);
        if (selectedPattern === 'down-grid') {
          // The first captured frame is the top of the first vertical stack.
          setCurrentStackImageUris(
            capturedImages.map(({ imageUri }) => imageUri)
          );
        }
      }

      if (direction === 'left' || direction === 'right') {
        setSideDirection(direction);
        if (selectedPattern === 'down-grid') {
          setDownImagesPerColumn(Math.max(1, initialDownImageCount));
          // Keep the complete previous vertical stack available as a row-by-row
          // ghost guide while the next stack is captured.
          setPreviousStackImageUris(currentStackImageUris);
          setCurrentStackImageUris([]);
        }
      }
      setCaptureDirection(direction);
    },
    [
      capturedImages,
      capturePattern,
      currentStackImageUris,
      initialDownImageCount,
      needsFirstDownImage,
      sideDirection,
    ]
  );

  const setOrientation = useCallback((orientation: CaptureOrientation) => {
    setState((current) => ({
      ...current,
      orientation,
      orientationSelected: true,
    }));
  }, []);

  const setImage = useCallback(
    (imageUri: string, captureMetadata?: CapturedPhotoMetadata) => {
      setState((current) => ({
        ...current,
        imageUri,
        captureMetadata,
        crop: undefined,
        blur: undefined,
        uploadStatus: 'idle',
      }));
      onImageCaptured?.(imageUri);
    },
    [onImageCaptured]
  );

  const replaceImage = useCallback((imageUri: string) => {
    setState((current) => ({
      ...current,
      imageUri,
      blur: undefined,
      uploadStatus: 'idle',
    }));
  }, []);

  const setCrop = useCallback((crop: CropRect) => {
    setState((current) => ({ ...current, crop }));
  }, []);

  const setBlur = useCallback((blur: BlurResult) => {
    setState((current) => ({ ...current, blur }));
  }, []);

  const setUpload = useCallback(
    (payload: { status: UploadStatus; progress?: number; error?: string }) => {
      setState((current) => ({
        ...current,
        uploadStatus: payload.status,
        uploadProgress: payload.progress ?? current.uploadProgress,
        error: payload.error,
      }));
    },
    []
  );

  const resetAudit = useCallback(() => {
    setState((current) => ({
      step: 'camera',
      orientation: current.orientation,
      orientationSelected: current.orientationSelected,
      metadata: {
        ...current.metadata,
        imageCounter: current.metadata.imageCounter + 1,
      },
      uploadStatus: 'idle',
      uploadProgress: 0,
    }));
  }, []);

  const saveCurrentImage = useCallback(
    (overrides?: Partial<AuditResult>) => {
      const imageUri = overrides?.imageUri ?? state.imageUri;
      if (!imageUri) return;
      if (capturedImages.some((image) => image.imageUri === imageUri)) return;
      const previousPosition =
        capturedImages[capturedImages.length - 1]?.captureMetadata?.position ??
        ([0, 0, 0] as CapturePosition);
      const captureMetadata =
        overrides?.captureMetadata ?? state.captureMetadata;
      const direction = captureMetadata?.direction;
      const nextPosition: CapturePosition =
        capturedImages.length === 0 || !direction
          ? [0, 0, 0]
          : direction === 'down'
            ? [previousPosition[0], previousPosition[1] + 1, 2]
            : direction === 'right'
              ? [previousPosition[0] + 1, 0, 1]
              : [previousPosition[0] + 1, 0, 3];
      const result: AuditResult = {
        imageUri,
        orientation: overrides?.orientation ?? state.orientation,
        crop: overrides?.crop ?? state.crop,
        blur: overrides?.blur ?? state.blur,
        imageRole:
          overrides?.imageRole ??
          (state.metadata.captureMode === 'product-front-back'
            ? capturedImages.some((image) => image.imageRole === 'facing')
              ? capturedImages.some((image) => image.imageRole === 'barcode')
                ? 'additional'
                : 'barcode'
              : 'facing'
            : undefined),
        captureMetadata: captureMetadata
          ? {
              ...captureMetadata,
              position: captureMetadata.position ?? nextPosition,
            }
          : undefined,
        metadata: overrides?.metadata ?? state.metadata,
      };
      const nextStackImageUris =
        capturePattern === 'down-grid'
          ? [...currentStackImageUris, result.imageUri]
          : currentStackImageUris;
      captureUndoHistory.current.push(() => {
        setCapturedImages(capturedImages);
        setCaptureDirection(captureDirection);
        setSideDirection(sideDirection);
        setCapturePattern(capturePattern);
        setInitialDownImageCount(initialDownImageCount);
        setColumnDownImageCount(columnDownImageCount);
        setDownImagesPerColumn(downImagesPerColumn);
        setCurrentStackImageUris(currentStackImageUris);
        setPreviousStackImageUris(previousStackImageUris);
        setState((current) => ({
          ...current,
          metadata: { ...current.metadata, imageCounter: state.metadata.imageCounter },
        }));
      });
      setCapturedImages((current) =>
        current.some((image) => image.imageUri === result.imageUri)
          ? current
          : [...current, result]
      );
      if (capturePattern === 'down-grid') {
        setCurrentStackImageUris(nextStackImageUris);
      }
      if (capturePattern === 'horizontal-continuous' && sideDirection) {
        // Left-first and right-first sessions retain the original behavior:
        // keep showing the chosen side after every captured image.
        setCaptureDirection(sideDirection);
      } else if (captureDirection === 'down') {
        if (sideDirection && downImagesPerColumn) {
          const nextDownCount = columnDownImageCount + 1;
          if (nextDownCount >= downImagesPerColumn) {
            setColumnDownImageCount(0);
            setPreviousStackImageUris(nextStackImageUris);
            setCurrentStackImageUris([]);
            setCaptureDirection(sideDirection);
          } else {
            setColumnDownImageCount(nextDownCount);
          }
        } else {
          // Before a side is chosen, remember how many images make one full
          // vertical column. Every later column repeats this exact count.
          setInitialDownImageCount((current) => current + 1);
        }
      } else if (captureDirection === 'left' || captureDirection === 'right') {
        // A horizontal arrow is valid for one transition image only. After it
        // is captured, automatically return to the vertical column flow.
        setColumnDownImageCount(0);
        setCaptureDirection('down');
      }
      onComplete?.(result);
      setState((current) => ({
        step: 'camera',
        orientation: current.orientation,
        orientationSelected: current.orientationSelected,
        metadata: {
          ...current.metadata,
          imageCounter: current.metadata.imageCounter + 1,
        },
        uploadStatus: 'idle',
        uploadProgress: 0,
      }));
    },
    [
      captureDirection,
      capturePattern,
      columnDownImageCount,
      currentStackImageUris,
      capturedImages,
      downImagesPerColumn,
      onComplete,
      sideDirection,
      state,
    ]
  );

  const goToStep = useCallback((step: AuditStep) => {
    setState((current) => ({ ...current, step }));
  }, []);

  const undoLastCapture = useCallback(() => {
    captureUndoHistory.current.pop()?.();
  }, []);

  const value = useMemo<AuditContextValue>(
    () => ({
      ...state,
      capturedImages,
      undoLastCapture: captureUndoHistory.current.length > 0 ? undoLastCapture : undefined,
      resumedImageCount: initialCaptureProgress?.images.length ?? 0,
      recaptureReferenceUri,
      enableOrientationGyroValidation,
      captureDirection,
      captureFlowLocked: Boolean(sideDirection) || needsFirstDownImage,
      overlapGuideImageUri:
        capturePattern === 'down-grid' && captureDirection === 'down'
          ? currentStackImageUris[currentStackImageUris.length - 1] ??
            previousStackImageUris[0]
          : capturePattern === 'down-grid' &&
              previousStackImageUris.length > 0
            ? previousStackImageUris[
                Math.min(
                  currentStackImageUris.length,
                  previousStackImageUris.length - 1
                )
              ]
            : undefined,
      requiresStackEndOverlap: capturePattern === 'down-grid' && captureDirection === 'down' &&
        Boolean(sideDirection && downImagesPerColumn && columnDownImageCount + 1 >= downImagesPerColumn),
      sideOverlapGuide:
        capturePattern === 'down-grid' &&
        captureDirection === 'down' &&
        sideDirection &&
        currentStackImageUris.length < previousStackImageUris.length
          ? {
              imageUri: previousStackImageUris[currentStackImageUris.length]!,
              direction: sideDirection,
            }
          : undefined,
      uploadUrl,
      setOrientation,
      setCaptureDirection: selectCaptureDirection,
      setImage,
      replaceImage,
      setCrop,
      setBlur,
      setUpload,
      resetAudit,
      saveCurrentImage,
      goToStep,
      onComplete,
      onFinish: onFinish && (() => onFinish({
        images: capturedImages,
        orientation: state.orientation,
        captureDirection,
        sideDirection,
        capturePattern,
        initialDownImageCount,
        columnDownImageCount,
        downImagesPerColumn,
        currentStackImageUris,
        previousStackImageUris,
      })),
      onClose,
      showOverlapGuide,
      overlapGuidePercent: Math.max(20, Math.min(45, overlapGuidePercent)),
    }),
    [
      state,
      capturedImages,
      initialCaptureProgress,
      undoLastCapture,
      initialDownImageCount,
      columnDownImageCount,
      downImagesPerColumn,
      recaptureReferenceUri,
      enableOrientationGyroValidation,
      captureDirection,
      capturePattern,
      currentStackImageUris,
      previousStackImageUris,
      needsFirstDownImage,
      sideDirection,
      uploadUrl,
      setOrientation,
      selectCaptureDirection,
      setImage,
      replaceImage,
      setCrop,
      setBlur,
      setUpload,
      resetAudit,
      saveCurrentImage,
      goToStep,
      onComplete,
      onFinish,
      onClose,
      showOverlapGuide,
      overlapGuidePercent,
    ]
  );

  return (
    <AuditContext.Provider value={value}>{children}</AuditContext.Provider>
  );
}

export function useAudit() {
  const context = useContext(AuditContext);
  if (!context) {
    throw new Error('useAudit must be used within AuditProvider');
  }
  return context;
}
