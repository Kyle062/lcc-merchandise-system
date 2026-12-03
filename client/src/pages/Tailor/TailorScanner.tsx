import { API_BASE, QR_SERVICE_BASE } from "../../config/api";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  Bell,
  FileText,
  LayoutDashboard,
  LogOut,
  QrCode,
  RefreshCw,
  Scissors,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { Html5Qrcode } from "html5-qrcode";
import "./TailorDashboard.css";
import "../Orders/Scanner.css";
import "./TailorScanner.css";
import logo from "../../assets/images/LCClogo1.png";
import Toast from "../../components/Toast/Toast";
import type { ToastMessage, ToastType } from "../../components/Toast/Toast";
import {
  getQrScanConfig,
  scanQrImageFile,
  startQrCamera,
  type QrDetectionBounds,
} from "../../utils/qrScanner";
import { buildSignedQrUrl } from "../../utils/signedQr";
import DownloadQrButton from "../../components/DownloadQrButton/DownloadQrButton";

type TailorCompareItem = {
  product_id: number;
  name: string;
  size: string | null;
  course: string | null;
  quantity: number;
  unit_price: number;
  subtotal: number;
};

type TailorCompareResult = {
  isValid: true;
  qrMatchesAdmin: boolean;
  message: string;
  group_id: number;
  group_code: string;
  currentStatus: string;
  total: number;
  student: {
    full_name: string;
    course: string;
  };
  scannedFingerprint: string;
  adminFingerprint: string;
  adminQrPayload: string;
  items: TailorCompareItem[];
};

const TailorScanner = () => {
  const navigate = useNavigate();
  const token = localStorage.getItem("token");

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [processing, setProcessing] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [manualQr, setManualQr] = useState("");
  const [result, setResult] = useState<TailorCompareResult | null>(null);
  const [invalidMessage, setInvalidMessage] = useState<string | null>(null);
  const [detectedBox, setDetectedBox] = useState<QrDetectionBounds | null>(null);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const scannerStartIdRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const processingRef = useRef(false);
  const resultOpenRef = useRef(false);

  const showToast = (type: ToastType, title: string, message?: string) => {
    setToasts((prev) => [...prev, { id: Date.now(), type, title, message }]);
  };
  const removeToast = (id: number) =>
    setToasts((prev) => prev.filter((toast) => toast.id !== id));

  const decodeAndCompare = useCallback(
    async (decodedText: string, lockAlreadyHeld = false) => {
      const qrText = String(decodedText || "").trim();
      if (!qrText) return;
      if (
        !lockAlreadyHeld &&
        (processingRef.current || resultOpenRef.current)
      ) {
        return;
      }

      processingRef.current = true;
      setProcessing(true);
      setInvalidMessage(null);

      try {
        const response = await fetch(`${API_BASE}/api/orders/verify-tailor`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ qr: qrText }),
        });
        const data = await response.json();

        if (!response.ok || !data.isValid) {
          const message = data.message || "Invalid or Tampered Receipt";
          resultOpenRef.current = false;
          setResult(null);
          setInvalidMessage(message);
          showToast("error", "QR Check Failed", message);
          return;
        }

        resultOpenRef.current = true;
        setResult(data);
        setManualQr("");
        showToast(
          data.qrMatchesAdmin ? "success" : "warning",
          data.qrMatchesAdmin ? "QR Matches" : "QR Differs",
          data.message,
        );
      } catch (error: any) {
        resultOpenRef.current = false;
        setResult(null);
        const message =
          error?.message || "Could not reach the server. Try again.";
        setInvalidMessage(message);
        showToast("error", "Connection Error", message);
      } finally {
        processingRef.current = false;
        setProcessing(false);
      }
    },
    [token],
  );

  const startScanner = useCallback(async () => {
    if (resultOpenRef.current) return;
    const startId = ++scannerStartIdRef.current;
    const readerEl = document.getElementById("tailor-reader");
    if (!readerEl) return;

    setCameraError(null);

    try {
      if (scannerRef.current) {
        try {
          if (scannerRef.current.isScanning) {
            await scannerRef.current.stop();
          }
          scannerRef.current.clear();
        } catch {
          // Ignore stale scanner cleanup and recreate below.
        }
        scannerRef.current = null;
      }
      if (startId !== scannerStartIdRef.current) return;

      const html5Qrcode = await startQrCamera({
        elementId: "tailor-reader",
        readerElement: readerEl,
        preferredFacingMode: "environment",
        config: getQrScanConfig(),
        onScan: (decodedText: string) => {
          void decodeAndCompare(decodedText);
        },
        onDetect: (detection) => {
          setDetectedBox(detection?.bounds || null);
        },
      });
      scannerRef.current = html5Qrcode;

      if (startId !== scannerStartIdRef.current) {
        try {
          if (html5Qrcode.isScanning) await html5Qrcode.stop();
          html5Qrcode.clear();
        } catch {
          // ignore stale stop
        }
      }
    } catch {
      if (startId === scannerStartIdRef.current) {
        scannerRef.current = null;
        setCameraError(
          "Camera could not start. Upload a QR image or paste the QR text below.",
        );
      }
    }
  }, [decodeAndCompare]);

  useEffect(() => {
    if (!token) {
      navigate("/login");
      return;
    }

    const startTimer = window.setTimeout(() => {
      void startScanner();
    }, 250);

    return () => {
      window.clearTimeout(startTimer);
      scannerStartIdRef.current += 1;
      if (scannerRef.current && scannerRef.current.isScanning) {
        scannerRef.current
          .stop()
          .then(() => scannerRef.current?.clear())
          .catch(console.error);
      }
    };
  }, [navigate, startScanner, token]);

  const handleLogout = () => {
    localStorage.removeItem("token");
    localStorage.removeItem("role");
    localStorage.removeItem("username");
    navigate("/login");
  };

  const handleQrFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || resultOpenRef.current) {
      return;
    }

    processingRef.current = true;
    setProcessing(true);
    setInvalidMessage(null);

    try {
      const decodedText = await scanQrImageFile(file);
      if (!decodedText.trim()) {
        throw new Error("No readable QR code was found in that image.");
      }
      await decodeAndCompare(decodedText, true);
    } catch (error: any) {
      const message =
        error?.message ||
        "No readable QR code was found in that image. Try a clearer screenshot.";
      setInvalidMessage(message);
      showToast("error", "QR Not Found", message);
      processingRef.current = false;
    } finally {
      event.target.value = "";
      processingRef.current = false;
      setProcessing(false);
    }
  };

  const handleManualScan = () => {
    const qrText = manualQr.trim();
    if (!qrText) {
      showToast("error", "QR Text Required", "Paste the QR text first.");
      return;
    }
    void decodeAndCompare(qrText);
  };

  const resetResult = () => {
    resultOpenRef.current = false;
    setResult(null);
    setInvalidMessage(null);
    setManualQr("");
    if (!scannerRef.current?.isScanning) {
      void startScanner();
    }
  };

  const statusClass = result
    ? `status-${result.currentStatus.toLowerCase().replace(/\s+/g, "-")}`
    : "";

  return (
    <div className="tailor-dashboard-container">
      <div className="toast-container">
        {toasts.map((toast) => (
          <Toast key={toast.id} toast={toast} onClose={removeToast} />
        ))}
      </div>

      <div className="tailor-sidebar">
        <div className="tailor-sidebar-header">
          <img src={logo} alt="LCC Logo" className="tailor-sidebar-logo" />
          <div>
            <div className="tailor-sidebar-title">LCC Tailor</div>
            <div className="tailor-sidebar-subtitle">Production System</div>
          </div>
        </div>
        <nav className="tailor-sidebar-nav">
          <NavLink
            to="/tailor-dashboard"
            className={({ isActive }) =>
              isActive ? "tailor-nav-item active" : "tailor-nav-item"
            }
          >
            <LayoutDashboard size={20} /> <span>Dashboard</span>
          </NavLink>
          <NavLink
            to="/tailor-queue"
            className={({ isActive }) =>
              isActive ? "tailor-nav-item active" : "tailor-nav-item"
            }
          >
            <Scissors size={20} /> <span>Work Queue</span>
          </NavLink>
          <NavLink
            to="/tailor-scanner"
            className={({ isActive }) =>
              isActive ? "tailor-nav-item active" : "tailor-nav-item"
            }
          >
            <QrCode size={20} /> <span>QR Check</span>
          </NavLink>
          <NavLink
            to="/tailor-reports"
            className={({ isActive }) =>
              isActive ? "tailor-nav-item active" : "tailor-nav-item"
            }
          >
            <FileText size={20} /> <span>Reports</span>
          </NavLink>
        </nav>
        <div className="tailor-sidebar-footer" onClick={handleLogout}>
          <LogOut size={20} /> <span>Logout</span>
        </div>
      </div>

      <div className="tailor-main-content">
        <div className="tailor-header">
          <div>
            <h1 className="tailor-header-title">QR Check</h1>
            <p className="tailor-scanner-subtitle">
              Compare an order QR with the QR saved in the admin order record.
            </p>
          </div>
          <div className="tailor-header-right">
            <Bell size={20} className="tailor-header-icon" />
            <div className="tailor-avatar">T</div>
          </div>
        </div>

        <div className="tailor-dashboard-content tailor-scanner-content">
          <div className="tailor-scanner-grid">
            <section className="tailor-scanner-card">
              <div className="tailor-scanner-card-head">
                <div>
                  <h2>Scan order QR</h2>
                  <p>Keep full QR in view. Alignment is flexible.</p>
                </div>
                <QrCode size={24} color="#d97706" />
              </div>

              <div className="camera-container tailor-scan-camera">
                <div id="tailor-reader" />

                {!result && !processing && !invalidMessage && (
                  <div className="scanner-overlay">
                    <div className="dimmed-background" />
                    {!detectedBox && (
                      <div className="scan-box">
                        <div className="corner top-left" />
                        <div className="corner top-right" />
                        <div className="corner bottom-left" />
                        <div className="corner bottom-right" />
                        <div className="laser-line" />
                      </div>
                    )}
                    {detectedBox && (
                      <div
                        className="qr-detected-box"
                        style={{
                          left: `${detectedBox.x * 100}%`,
                          top: `${detectedBox.y * 100}%`,
                          width: `${detectedBox.width * 100}%`,
                          height: `${detectedBox.height * 100}%`,
                        }}
                      >
                        <span className="qr-detected-label">QR recognized</span>
                      </div>
                    )}
                  </div>
                )}

                {processing && (
                  <div className="tailor-scan-loading">
                    <RefreshCw size={42} className="tailor-scan-spinner" />
                    <strong>Checking QR...</strong>
                  </div>
                )}
              </div>

              {cameraError && (
                <div className="tailor-scan-inline-alert">
                  <AlertTriangle size={18} />
                  <span>{cameraError}</span>
                </div>
              )}

              <div className="tailor-scan-tools">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  className="scanner-file-input"
                  onChange={handleQrFile}
                />
                <button
                  type="button"
                  className="tailor-scan-tool-btn"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={processing || !!result}
                >
                  <Upload size={16} /> Upload QR image
                </button>

                <form
                  className="tailor-scan-manual"
                  onSubmit={(event) => {
                    event.preventDefault();
                    handleManualScan();
                  }}
                >
                  <input
                    type="text"
                    value={manualQr}
                    onChange={(event) => setManualQr(event.target.value)}
                    placeholder="Paste QR text"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={processing || !!result}
                    aria-label="Paste QR text"
                  />
                  <button
                    type="submit"
                    className="tailor-scan-tool-btn primary"
                    disabled={processing || !!result || !manualQr.trim()}
                  >
                    Use QR text
                  </button>
                </form>
              </div>
            </section>

            <section
              className={`tailor-scan-result-card ${
                result
                  ? result.qrMatchesAdmin
                    ? "match"
                    : "differs"
                  : ""
              }`}
            >
              {!result && !invalidMessage && (
                <div className="tailor-scan-empty">
                  <div className="tailor-scan-empty-icon">
                    <ShieldCheck size={34} />
                  </div>
                  <h2>Waiting for a QR</h2>
                  <p>
                    The scanned order QR and the admin order QR fingerprint will
                    appear here.
                  </p>
                </div>
              )}

              {invalidMessage && !result && (
                <div className="tailor-scan-error">
                  <ShieldAlert size={38} />
                  <h2>QR check failed</h2>
                  <p>{invalidMessage}</p>
                  <button type="button" onClick={resetResult}>
                    <RefreshCw size={15} /> Try another QR
                  </button>
                </div>
              )}

              {result && (
                <div className="tailor-scan-result">
                  <div className="tailor-scan-result-head">
                    <div
                      className={`tailor-scan-result-icon ${
                        result.qrMatchesAdmin ? "match" : "differs"
                      }`}
                    >
                      {result.qrMatchesAdmin ? (
                        <ShieldCheck size={28} />
                      ) : (
                        <ShieldAlert size={28} />
                      )}
                    </div>
                    <div>
                      <h2>
                        {result.qrMatchesAdmin
                          ? "Matches admin record"
                          : "Different QR"}
                      </h2>
                      <p>{result.message}</p>
                    </div>
                  </div>

                  <div className="tailor-scan-fingerprints">
                    <div>
                      <span>Scanned order QR</span>
                      <code>{result.scannedFingerprint || "Unavailable"}</code>
                    </div>
                    <div>
                      <span>Admin order QR</span>
                      <code>{result.adminFingerprint || "Not stored"}</code>
                    </div>
                  </div>

                  {result.adminQrPayload && (
                    <div className="tailor-scan-admin-qr">
                      <img
                        src={buildSignedQrUrl(
                          { qr_payload: result.adminQrPayload },
                          QR_SERVICE_BASE,
                        )}
                        alt={`Admin QR for order ${result.group_code}`}
                      />
                      <div>
                        <span>Admin order QR</span>
                        <strong>{result.group_code}</strong>
                        <DownloadQrButton
                          url={buildSignedQrUrl(
                            { qr_payload: result.adminQrPayload },
                            QR_SERVICE_BASE,
                          )}
                          filename={`order-${result.group_code || result.group_id}`}
                        />
                      </div>
                    </div>
                  )}

                  <div className="tailor-scan-order-meta">
                    <div>
                      <span>Order code</span>
                      <strong>{result.group_code}</strong>
                    </div>
                    <div>
                      <span>Student</span>
                      <strong>{result.student?.full_name || "Unknown"}</strong>
                    </div>
                    <div>
                      <span>Course</span>
                      <strong>{result.student?.course || "Not set"}</strong>
                    </div>
                    <div>
                      <span>Status</span>
                      <span className={`tailor-badge ${statusClass}`}>
                        {result.currentStatus}
                      </span>
                    </div>
                  </div>

                  <div className="tailor-scan-items">
                    <table>
                      <thead>
                        <tr>
                          <th>Item</th>
                          <th>Size</th>
                          <th>Qty</th>
                          <th>Subtotal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.items.map((item, index) => (
                          <tr
                            key={`${item.product_id}-${item.size || "na"}-${index}`}
                          >
                            <td>
                              {item.name}
                              {item.course ? ` (${item.course})` : ""}
                            </td>
                            <td>{item.size || "N/A"}</td>
                            <td>{item.quantity}</td>
                            <td>
                              ₱{Number(item.subtotal).toLocaleString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="tailor-scan-total">
                    <span>Total</span>
                    <strong>₱{Number(result.total).toLocaleString()}</strong>
                  </div>

                  <button
                    type="button"
                    className="tailor-scan-again"
                    onClick={resetResult}
                  >
                    <RefreshCw size={15} /> Scan another QR
                  </button>
                </div>
              )}
            </section>
          </div>

          {result && !result.qrMatchesAdmin && (
            <p className="tailor-scan-footnote">
              This QR is valid for the order, but it is not the exact QR copy
              stored in the admin record. Ask the admin to show the admin order
              QR and scan that copy.
            </p>
          )}

          {!result && !invalidMessage && (
            <button
              type="button"
              className="tailor-scan-back"
              onClick={() => navigate("/tailor-queue")}
            >
              <X size={15} /> Back to work queue
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default TailorScanner;
