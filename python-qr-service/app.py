from flask import Flask, request, jsonify, send_file   # Flask core: app, query params, JSON responses, file streaming
from flask_cors import CORS                            # Enables cross-origin requests from the frontend
import qrcode                                          # QR code generator library
import io                                              # In-memory byte streams (used for the image buffer)
import json                                            # Canonical JSON for signed QR payloads

app = Flask(__name__)                                  # Creates the Flask application instance
CORS(app, resources={r"/*": {"origins": "*"}})         # Allow ALL origins on ALL routes (dev-friendly, lock down in prod)


@app.route("/health", methods=["GET"])
def health():
    return jsonify({"ok": True, "service": "qr"})


def canonical_json(value):
    """Return stable UTF-8 JSON: sorted keys, no insignificant whitespace."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def build_signed_qr_payload(data, sig):
    """Return canonical data plus an RSA-SHA256 signature; signing stays in Node.js."""
    if isinstance(data, str):
        data = json.loads(data)
    canonical_data = canonical_json(data)
    return canonical_json({"data": canonical_data, "sig": sig})


# ─────────────────────────────────────────────
# ROUTE: /generate-qr  (GET or POST)
# Input: canonical order `data` plus RSA-SHA256 `sig` from the Node backend.
# Output: PNG QR containing canonical {"data":"...canonical_payload...","sig":"..."}.
# The private key is read only by Node.js; this service never emits unsigned order QRs.
# ─────────────────────────────────────────────
@app.route("/generate-qr", methods=["GET", "POST"])
def generate_qr():
    body = request.get_json(silent=True) or {}
    source = request.args if request.method == "GET" else {**request.args, **body}
    raw_qr = source.get("qr")

    try:
        if isinstance(raw_qr, str):
            source = json.loads(raw_qr)
        data = source.get("data", source.get("payload"))
        sig = source.get("sig", source.get("signature"))
        if data is None or not isinstance(sig, str) or not sig:
            return jsonify({"error": "Canonical order data and RSA signature are required"}), 400
        qr_text = build_signed_qr_payload(data, sig)
    except (TypeError, ValueError, json.JSONDecodeError):
        return jsonify({"error": "Canonical order data must be valid JSON"}), 400

    qr = qrcode.QRCode(
        version=None,                                  # Auto-select the smallest QR version that fits
        error_correction=1,                            # Error correction level L for compact receipts
        box_size=10,                                   # Pixels per QR module
        border=4,                                      # Quiet zone border (4 modules, standard minimum)
    )
    qr.add_data(qr_text)
    qr.make(fit=True)

    img = qr.make_image(fill_color="black", back_color="white")  # Render QR as a PIL image

    buf = io.BytesIO()                                 # In-memory buffer — avoids writing to disk
    img.save(buf)                                      # Save PNG bytes into the buffer
    buf.seek(0)                                        # ⚠️ Rewind to start — required, else 0 bytes are sent

    return send_file(buf, mimetype="image/png")        # Stream the PNG buffer back as the response


# Starts the server on all interfaces so a phone on the same WiFi can reach it
if __name__ == '__main__':
    # ✅ host='0.0.0.0' is required for your phone to reach it
    app.run(host='0.0.0.0', port=8000, debug=True)     # Port 8000; debug=True = auto-reload (dev only)