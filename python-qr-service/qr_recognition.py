"""Server-side QR recognition using OpenCV's built-in QR detector."""

from __future__ import annotations

from typing import Any

import cv2
import numpy as np


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


def _normalized_bounds(points: np.ndarray, width: int, height: int) -> dict[str, float]:
    if points.size == 0:
        return {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0}

    pts = points.reshape(-1, 2).astype(float)
    min_x = float(pts[:, 0].min())
    max_x = float(pts[:, 0].max())
    min_y = float(pts[:, 1].min())
    max_y = float(pts[:, 1].max())

    return {
        "x": _clamp01(min_x / width),
        "y": _clamp01(min_y / height),
        "width": _clamp01((max_x - min_x) / width),
        "height": _clamp01((max_y - min_y) / height),
    }


def _result(text: str, points: np.ndarray, width: int, height: int) -> dict[str, Any]:
    clean_points = []
    if points.size:
        for point in points.reshape(-1, 2):
            clean_points.append([float(point[0]), float(point[1])])

    return {
        "recognized": True,
        "qr_text": text,
        "bounds": _normalized_bounds(points, width, height),
        "points": clean_points,
    }


def _decode_image(image: np.ndarray) -> dict[str, Any] | None:
    if image is None or image.size == 0:
        return None

    height, width = image.shape[:2]
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)

    # Try several orientations/quality levels. One clear frame is enough; blurry
    # frames keep scanning in the browser and Python can recover later.
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    enhanced = clahe.apply(gray)
    variants = [
        image,
        gray,
        enhanced,
        cv2.GaussianBlur(gray, (3, 3), 0),
        cv2.adaptiveThreshold(
            enhanced,
            255,
            cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
            cv2.THRESH_BINARY,
            11,
            2,
        ),
    ]

    detector = cv2.QRCodeDetector()
    for variant in variants:
        try:
            text, points, _ = detector.detectAndDecode(variant)
            if text and points is not None:
                return _result(text, points, width, height)
        except cv2.error:
            pass

        try:
            found, texts, points, _ = detector.detectAndDecodeMulti(variant)
            if found and points is not None:
                for text, item_points in zip(texts, points):
                    if text:
                        return _result(text, item_points, width, height)
        except (cv2.error, ValueError):
            pass

    return None


def recognize_qr_from_bytes(image_bytes: bytes) -> dict[str, Any] | None:
    if not image_bytes:
        return None

    data = np.frombuffer(image_bytes, dtype=np.uint8)
    image = cv2.imdecode(data, cv2.IMREAD_COLOR)
    return _decode_image(image)
