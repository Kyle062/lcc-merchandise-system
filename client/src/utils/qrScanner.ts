import { Html5Qrcode, Html5QrcodeSupportedFormats } from "html5-qrcode";
import { BrowserQRCodeReader } from "@zxing/browser";
import { DecodeHintType } from "@zxing/library";
import jsQR from "jsqr";
import { QR_SERVICE_BASE } from "../config/api";

// One shared scanner path for admin and tailor.

export type QrDetectionBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type QrDetection = {
  text: string;
  bounds: QrDetectionBounds;
  source: string;
};

export const createQrScanner = (elementId: string): Html5Qrcode =>
  new Html5Qrcode(elementId, {
    verbose: false,
    formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
    experimentalFeatures: {
      useBarCodeDetectorIfSupported: true,
    },
  });

// Scan the whole camera frame. A fixed square would reject QRs that are slightly
// off-center. Keep the visual frame as guidance, not as a decoding restriction.
export type QrScanConfig = {
  fps: number;
  qrbox?: { width: number; height: number };
  aspectRatio?: number;
  disableFlip?: boolean;
  videoConstraints?: MediaTrackConstraints;
};

export const getQrScanConfig = (_facingMode?: "environment" | "user"): QrScanConfig => ({
  fps: 15,
  disableFlip: false,
});

const uniqueInputs = (inputs: MediaTrackConstraints[]): MediaTrackConstraints[] => {
  const seen = new Set<string>();
  return inputs.filter((input) => {
    const key = JSON.stringify(input);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

// Some browsers have a working `getUserMedia({video:true})` but reject
// `facingMode`. First obtain a real deviceId, then try explicit camera ids.
export const getCameraInputs = async (
  preferredFacingMode: "environment" | "user" = "environment",
): Promise<MediaTrackConstraints[]> => {
  const inputs: MediaTrackConstraints[] = [];

  if (navigator.mediaDevices?.getUserMedia) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: false,
      });
      const tracks = stream.getVideoTracks();
      const settings = tracks[0]?.getSettings();
      tracks.forEach((track) => track.stop());
      stream.getTracks().forEach((track) => track.stop());

      if (settings?.deviceId) {
        inputs.push({ deviceId: { exact: settings.deviceId } });
      }
    } catch {
      // Permission/facing-mode failures can still have explicit device ids.
    }
  }

  if (navigator.mediaDevices?.enumerateDevices) {
    try {
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter(
        (device) => device.kind === "videoinput",
      );
      for (const camera of cameras) {
        if (camera.deviceId) inputs.push({ deviceId: { exact: camera.deviceId } });
      }
    } catch {
      // Ignore browsers without device enumeration.
    }
  }

  // `getCameras()` can discover ids on browsers that don't return them above.
  try {
    const cameras = await Html5Qrcode.getCameras();
    for (const camera of cameras) {
      if (camera.id) inputs.push({ deviceId: { exact: camera.id } });
    }
  } catch {
    // Fall back to facing mode.
  }

  inputs.push({ facingMode: preferredFacingMode });
  inputs.push({
    facingMode: preferredFacingMode === "environment" ? "user" : "environment",
  });

  return uniqueInputs(inputs);
};

const clamp01 = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

const normalizeBounds = (
  x: number,
  y: number,
  width: number,
  height: number,
  imageWidth: number,
  imageHeight: number,
): QrDetectionBounds => ({
  x: clamp01(x / imageWidth),
  y: clamp01(y / imageHeight),
  width: clamp01(width / imageWidth),
  height: clamp01(height / imageHeight),
});

const recognizeQrWithPython = async (
  image: Blob,
  filename = "qr.png",
): Promise<QrDetection | null> => {
  try {
    const formData = new FormData();
    formData.append("image", image, filename);

    const response = await fetch(`${QR_SERVICE_BASE}/recognize-qr`, {
      method: "POST",
      body: formData,
    });
    if (!response.ok) return null;

    const data = await response.json();
    if (!data?.recognized || typeof data.qr_text !== "string") return null;

    const bounds = data.bounds || {};
    return {
      text: data.qr_text,
      bounds: {
        x: clamp01(Number(bounds.x) || 0),
        y: clamp01(Number(bounds.y) || 0),
        width: clamp01(Number(bounds.width) || 1),
        height: clamp01(Number(bounds.height) || 1),
      },
      source: typeof data.source === "string" ? data.source : "opencv",
    };
  } catch {
    return null;
  }
};

const createQrHints = (): Map<DecodeHintType, any> => {
  const hints = new Map<DecodeHintType, unknown>();
  hints.set(DecodeHintType.TRY_HARDER, true);
  return hints as Map<DecodeHintType, any>;
};

const boundsFromPoints = (
  points: Array<{ x: number; y: number }>,
  imageWidth: number,
  imageHeight: number,
): QrDetectionBounds => {
  const validPoints = points.filter(
    (point) =>
      Number.isFinite(point.x) && Number.isFinite(point.y),
  );
  if (validPoints.length === 0) return { x: 0, y: 0, width: 1, height: 1 };
  const minX = Math.min(...validPoints.map((point) => point.x));
  const maxX = Math.max(...validPoints.map((point) => point.x));
  const minY = Math.min(...validPoints.map((point) => point.y));
  const maxY = Math.max(...validPoints.map((point) => point.y));
  return normalizeBounds(
    minX,
    minY,
    maxX - minX,
    maxY - minY,
    imageWidth,
    imageHeight,
  );
};

const startVideoQrFallback = (
  scanner: Html5Qrcode,
  readerElement: HTMLElement,
  onScan: (decodedText: string) => void,
  onDetect?: (detection: QrDetection | null) => void,
): void => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const reader = new BrowserQRCodeReader(createQrHints());
  if (!context) return;

  let frameNumber = 0;
  let lastText = "";
  let lastScanAt = 0;
  let hadDetection = false;

  const emitDetection = (detection: QrDetection | null) => {
    if (detection) {
      hadDetection = true;
      onDetect?.(detection);
    } else if (hadDetection) {
      hadDetection = false;
      onDetect?.(null);
    }
  };

  const scanFrame = () => {
    if (!scanner.isScanning || !readerElement.isConnected) return;

    const video = readerElement.querySelector("video");
    const width = video?.videoWidth || 0;
    const height = video?.videoHeight || 0;

    if (video && video.readyState >= 2 && width > 0 && height > 0 && frameNumber++ % 2 === 0) {
      try {
        canvas.width = width;
        canvas.height = height;
        context.imageSmoothingEnabled = false;
        context.drawImage(video, 0, 0, width, height);

        const imageData = context.getImageData(0, 0, width, height);
        const jsQrResult = jsQR(imageData.data, width, height, {
          inversionAttempts: "attemptBoth",
        });
        let decodedText: string | null = jsQrResult?.data || null;
        let detection: QrDetection | null = null;

        if (jsQrResult?.location) {
          const points = [
            jsQrResult.location.topLeftCorner,
            jsQrResult.location.topRightCorner,
            jsQrResult.location.bottomRightCorner,
            jsQrResult.location.bottomLeftCorner,
          ];
          detection = {
            text: jsQrResult.data,
            bounds: boundsFromPoints(points, width, height),
            source: "jsQR",
          };
        }

        if (!decodedText) {
          try {
            const zxingResult = reader.decodeFromCanvas(canvas);
            decodedText = zxingResult.getText();
            const zxingPoints = (
              typeof zxingResult.getResultPoints === "function"
                ? zxingResult.getResultPoints() || []
                : []
            ).flatMap((point) => {
              const x = typeof point?.getX === "function" ? point.getX() : undefined;
              const y = typeof point?.getY === "function" ? point.getY() : undefined;
              return Number.isFinite(x) && Number.isFinite(y)
                ? [{ x: Number(x), y: Number(y) }]
                : [];
            });
            detection = {
              text: decodedText,
              bounds: boundsFromPoints(zxingPoints, width, height),
              source: "zxing",
            };
          } catch {
            // Normal frames without a QR are expected.
          }
        }

        emitDetection(detection);

        const now = Date.now();
        if (
          decodedText &&
          (decodedText !== lastText || now - lastScanAt > 1500)
        ) {
          lastText = decodedText;
          lastScanAt = now;
          onScan(decodedText);
        }
      } catch {
        // Keep scanning; one imperfect frame should not stop recognition.
        emitDetection(null);
      }
    }

    window.requestAnimationFrame(scanFrame);
  };

  window.requestAnimationFrame(scanFrame);
};

export const startQrCamera = async ({
  elementId,
  readerElement,
  preferredFacingMode = "environment",
  config,
  onScan,
  onDetect,
}: {
  elementId: string;
  readerElement: HTMLElement;
  preferredFacingMode?: "environment" | "user";
  config: QrScanConfig;
  onScan: (decodedText: string) => void;
  onDetect?: (detection: QrDetection | null) => void;
}): Promise<Html5Qrcode> => {
  readerElement.innerHTML = "";
  const inputs = await getCameraInputs(preferredFacingMode);
  let lastError: unknown = new Error("Camera could not be started.");

  for (const input of inputs) {
    const scanner = createQrScanner(elementId);
    try {
      const videoConstraints: MediaTrackConstraints = {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30 },
        ...config.videoConstraints,
        ...input,
      };
      await scanner.start(
        input,
        { ...config, videoConstraints },
        onScan,
        () => {},
      );
      startVideoQrFallback(scanner, readerElement, onScan, onDetect);
      return scanner;
    } catch (error) {
      lastError = error;
      try {
        if (scanner.isScanning) await scanner.stop();
        scanner.clear();
      } catch {
        // Ignore failed cleanup before trying the next camera.
      }
      readerElement.innerHTML = "";
    }
  }

  throw lastError;
};

const loadImageFromFile = async (file: File): Promise<HTMLImageElement> => {
  const objectUrl = URL.createObjectURL(file);
  const image = new Image();

  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Could not load QR image."));
      image.src = objectUrl;
    });
    return image;
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
};

const decodeImageOnCanvas = async (file: File): Promise<string> => {
  const image = await loadImageFromFile(file);
  const canvas = document.createElement("canvas");
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Could not process QR image.");
  context.imageSmoothingEnabled = false;
  context.drawImage(image, 0, 0, width, height);

  const hints = new Map<DecodeHintType, unknown>();
  hints.set(DecodeHintType.TRY_HARDER, true);
  const reader = new BrowserQRCodeReader(hints as Map<DecodeHintType, any>);

  const objectUrl = image.src.startsWith("blob:") ? image.src : "";
  try {
    const imageData = context.getImageData(0, 0, width, height);
    const jsQrResult = jsQR(imageData.data, width, height, {
      inversionAttempts: "attemptBoth",
    });
    if (jsQrResult?.data) return jsQrResult.data;

    return reader.decodeFromCanvas(canvas).getText();
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
};

export const scanQrImageFile = async (file: File): Promise<string> => {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please choose an image file.");
  }

  // Browser canvas/ZXing, Python OpenCV, and html5-qrcode all get a chance.
  try {
    return await decodeImageOnCanvas(file);
  } catch {
    const pythonDetection = await recognizeQrWithPython(
      file,
      file.name || "qr.png",
    );
    if (pythonDetection?.text) return pythonDetection.text;

    const elementId = `qr-image-reader-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const host = document.createElement("div");
    host.id = elementId;
    host.style.position = "fixed";
    host.style.left = "-10000px";
    host.style.top = "0";
    host.style.width = "800px";
    host.style.height = "800px";
    host.style.overflow = "hidden";
    document.body.appendChild(host);

    const scanner = new Html5Qrcode(elementId);
    try {
      return await scanner.scanFile(file, true);
    } finally {
      try {
        scanner.clear();
      } catch {
        // ignore cleanup errors
      }
      host.remove();
    }
  }
};
