from flask import Flask, request, jsonify, send_file   # Flask core: app, query params, JSON responses, file streaming
from flask_cors import CORS                            # Enables cross-origin requests from the frontend
import qrcode                                          # QR code generator library
from qrcode.constants import ERROR_CORRECT_Q           # Higher error-correction for blurry/screen-rendered QRs
import io                                              # In-memory byte streams (used for the image buffer)

from qr_recognition import recognize_qr_from_bytes

app = Flask(__name__)                                  # Creates the Flask application instance
CORS(app, resources={r"/*": {"origins": "*"}})         # Allow ALL origins on ALL routes (dev-friendly, lock down in prod)

QR_ENVELOPE_PREFIX = "LCCQR1."
MAX_QR_CHARS = 16000


@app.route("/health", methods=["GET"])
def health():
    return jsonify({"ok": True, "service": "qr"})


# ─────────────────────────────────────────────
# ROUTE: /generate-qr  (GET or POST)
# Input: one opaque `qr` envelope produced by the Node backend.
# Output: PNG QR containing that envelope. This service never sees order data,
# private keys, plaintext signatures, or unencrypted receipt fields.
# ─────────────────────────────────────────────
@app.route("/generate-qr", methods=["GET", "POST"])
def generate_qr():
    body = request.get_json(silent=True) or {}
    source = request.args if request.method == "GET" else {**request.args, **body}
    qr_text = source.get("qr")

    if not isinstance(qr_text, str) or not qr_text.startswith(QR_ENVELOPE_PREFIX):
        return jsonify({"error": "An encrypted receipt envelope is required"}), 400
    if len(qr_text) > MAX_QR_CHARS:
        return jsonify({"error": "Receipt envelope is too large"}), 413

    qr = qrcode.QRCode(
        version=None,                                  # Auto-select the smallest QR version that fits
        error_correction=ERROR_CORRECT_Q,              # Error correction level Q for blurry/screen-rendered QRs
        box_size=12,                                   # Pixels per QR module
        border=4,                                      # Quiet zone border (4 modules, standard minimum)
    )
    qr.add_data(qr_text)
    qr.make(fit=True)

    img = qr.make_image(fill_color="black", back_color="white")  # Render QR as a PIL image

    buf = io.BytesIO()                                 # In-memory buffer — avoids writing to disk
    img.save(buf)                                      # Save PNG bytes into the buffer
    buf.seek(0)                                        # ⚠️ Rewind to start — required, else 0 bytes are sent

    return send_file(buf, mimetype="image/png")        # Stream the PNG buffer back as the response


# ─────────────────────────────────────────────
# ROUTE: /recognize-qr (POST)
# Input: multipart image named `image` (or `file`) or raw image bytes.
# Output: recognized QR text, normalized corner/bounding-box coordinates.
# This route never validates or decrypts LCC order data; Node verifies that.
# ─────────────────────────────────────────────
@app.route("/recognize-qr", methods=["POST"])
def recognize_qr():
    uploaded = request.files.get("image") or request.files.get("file")
    image_bytes = uploaded.read() if uploaded else request.get_data()

    result = recognize_qr_from_bytes(image_bytes)
    if result is None:
        return jsonify({"recognized": False, "qr_text": None, "bounds": None, "points": []})

    result["source"] = "opencv"
    return jsonify(result)


# Starts the server on all interfaces so a phone on the same WiFi can reach it
if __name__ == '__main__':
    # ✅ host='0.0.0.0' is required for your phone to reach it
    app.run(host='0.0.0.0', port=8000, debug=True)     # Port 8000; debug=True = auto-reload (dev only)