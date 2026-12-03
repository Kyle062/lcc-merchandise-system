import { Html5Qrcode } from "html5-qrcode";
import { BrowserQRCodeReader } from "@zxing/browser";
import { DecodeHintType } from "@zxing/library";
import jsQR from "jsqr";

// One shared scanner path for admin and tailor.

export const createQrScanner = (elementId: string): Html5Qrcode =>
  new Html5Qrcode(elementId);

// Previously working html5-qrcode camera settings. Keep them unchanged; add a
// permissive device-id fallback instead of forcing a specific camera facing.
export type QrScanConfig = {
  fps: number;
  qrbox: { width: number; height: number };
  aspectRatio: number;
};

export const getQrScanConfig = (_facingMode?: "environment" | "user"): QrScanConfig => ({
  fps: 10,
  qrbox: { width: 280, height: 280 },
  aspectRatio: 1.0,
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

export const startQrCamera = async ({
  elementId,
  readerElement,
  preferredFacingMode = "environment",
  config,
  onScan,
}: {
  elementId: string;
  readerElement: HTMLElement;
  preferredFacingMode?: "environment" | "user";
  config: QrScanConfig;
  onScan: (decodedText: string) => void;
}): Promise<Html5Qrcode> => {
  readerElement.innerHTML = "";
  const inputs = await getCameraInputs(preferredFacingMode);
  let lastError: unknown = new Error("Camera could not be started.");

  for (const input of inputs) {
    const scanner = createQrScanner(elementId);
    try {
      await scanner.start(input, config, onScan, () => {});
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

  // Canvas + ZXing is reliable for large, high-version order receipts. Fall
  // back to html5-qrcode's file scanner if this decoder cannot read the image.
  try {
    return await decodeImageOnCanvas(file);
  } catch (canvasError) {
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
