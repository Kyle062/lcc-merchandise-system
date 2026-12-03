import { API_BASE, QR_SERVICE_BASE } from "../../config/api";
import React, { useCallback, useEffect, useState, useRef } from "react";
import { useNavigate } from "react-router-dom";
import {
  BarChart3,
  LayoutDashboard,
  Package,
  ShoppingCart,
  Users,
  Settings,
  LogOut,
  QrCode,
  RefreshCw,
  Trash2,
  X,
  AlertTriangle,
  CheckCircle,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { Html5Qrcode } from "html5-qrcode";
import "../Orders/Orders.css";
import "./Scanner.css";
import logo from "../../assets/images/LCClogo1.png";
import Toast from "../../components/Toast/Toast";
import type { ToastMessage, ToastType } from "../../components/Toast/Toast";
import { isGroupBlocked } from "../../utils/blockedOrders";
import {
  getQrScanConfig,
  scanQrImageFile,
  startQrCamera,
  type QrDetectionBounds,
} from "../../utils/qrScanner";
import { buildSignedQrUrl } from "../../utils/signedQr";
import DownloadQrButton from "../../components/DownloadQrButton/DownloadQrButton";

type ScanDiagnostic = {
  code: string;
  title: string;
  message: string;
  hint?: string;
};

const Scanner = () => {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanDiagnostic, setScanDiagnostic] =
    useState<ScanDiagnostic | null>(null);
  const [tamperDiffs, setTamperDiffs] = useState<any[]>([]);
  const [signedSnapshot, setSignedSnapshot] = useState<any>(null);
  const [successData, setSuccessData] = useState<any>(null);

  const [previewData, setPreviewData] = useState<any>(null);
  const [previewUser, setPreviewUser] = useState<any>(null);
  const [editedItems, setEditedItems] = useState<any[]>([]);
  const [manualQr, setManualQr] = useState("");
  const [detectedBox, setDetectedBox] = useState<QrDetectionBounds | null>(null);

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const showToast = (type: ToastType, title: string, message?: string) => {
    setToasts((prev) => [...prev, { id: Date.now(), type, title, message }]);
  };
  const removeToast = (id: number) =>
    setToasts((prev) => prev.filter((t) => t.id !== id));

  const token = localStorage.getItem("token");
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scannerStartIdRef = useRef(0);
  const isProcessingRef = useRef(false);
  const previewOpenRef = useRef(false);
  const verifiedQrRef = useRef<string | null>(null);

  const showScanDiagnostic = (diagnostic: ScanDiagnostic) => {
    setScanDiagnostic(diagnostic);
    setScanError(diagnostic.message);
  };

  const clearScanDiagnostic = () => {
    setScanDiagnostic(null);
    setScanError(null);
    setTamperDiffs([]);
    setSignedSnapshot(null);
  };

  const mapScanError = (code: unknown, message: string): ScanDiagnostic => {
    switch (code) {
      case "ALREADY_CLAIMED":
        return {
          code: "ALREADY_CLAIMED",
          title: "Already Claimed",
          message,
          hint: "This order has already been processed. Do not scan it again.",
        };
      case "INVALID_RECEIPT":
        return {
          code: "INVALID_RECEIPT",
          title: "Security Alert",
          message,
          hint: "Scan an unaltered signed receipt.",
        };
      case "INVALID_ORDER":
        return {
          code: "INVALID_ORDER",
          title: "Invalid Order",
          message,
          hint: "Confirm the QR belongs to this system and try again.",
        };
      case "REFUNDED_ORDER":
        return {
          code: "REFUNDED_ORDER",
          title: "Order Refunded",
          message,
          hint: "Refunded receipts cannot be claimed at the counter.",
        };
      case "STATUS_CONFLICT":
        return {
          code: "STATUS_CONFLICT",
          title: "Status Changed",
          message,
          hint: "Refresh Order Management and scan the latest receipt.",
        };
      case "UNSUPPORTED_QR":
        return {
          code: "UNSUPPORTED_QR",
          title: "Unsupported QR",
          message,
          hint: "Expected a signed LCC-ORDER receipt QR code.",
        };
      default:
        return {
          code: "SCAN_FAILED",
          title: "Scan Failed",
          message,
          hint: "Check the connection and try the scan again.",
        };
    }
  };

  const getCameraPrecheck = async (): Promise<ScanDiagnostic | null> => {
    if (typeof window !== "undefined" && !window.isSecureContext) {
      return {
        code: "INSECURE_CONTEXT",
        title: "Camera Unavailable",
        message: "Camera access requires HTTPS or localhost.",
        hint: "Open the app over HTTPS or use localhost, then retry.",
      };
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      return {
        code: "NO_CAMERA_API",
        title: "Camera Unavailable",
        message: "This browser does not expose camera access.",
        hint: "Use a current Chrome, Edge, or Safari browser.",
      };
    }
    try {
      const permission = await navigator.permissions?.query?.({
        name: "camera" as PermissionName,
      });
      if (permission?.state === "denied") {
        return {
          code: "CAMERA_PERMISSION",
          title: "Camera Permission Denied",
          message: "The browser is blocking camera access for this site.",
          hint: "Allow camera access in the browser address bar, then retry.",
        };
      }
    } catch {
      // Permission API is optional; the start() error below is more specific.
    }
    return null;
  };

  const startScanner = useCallback(async () => {
    if (previewOpenRef.current) return;
    const startId = ++scannerStartIdRef.current;

    const precheck = await getCameraPrecheck();
    if (precheck) {
      if (startId === scannerStartIdRef.current) showScanDiagnostic(precheck);
      return;
    }
    if (startId !== scannerStartIdRef.current) return;

    const readerEl = document.getElementById("reader");
    if (!readerEl) return;

    try {
      if (scannerRef.current) {
        try {
          if (scannerRef.current.isScanning) {
            await scannerRef.current.stop();
          }
          scannerRef.current.clear();
        } catch {
          // Ignore stale scanner cleanup errors and recreate below.
        }
        scannerRef.current = null;
      }

      const html5Qrcode = await startQrCamera({
        elementId: "reader",
        readerElement: readerEl,
        preferredFacingMode: "environment",
        config: getQrScanConfig(),
        onScan: (decodedText: string) => {
          void processScan(decodedText);
        },
        onDetect: (detection) => {
          setDetectedBox(detection?.bounds || null);
        },
      });
      scannerRef.current = html5Qrcode;
      clearScanDiagnostic();

      if (startId !== scannerStartIdRef.current) {
        try {
          if (html5Qrcode.isScanning) await html5Qrcode.stop();
          html5Qrcode.clear();
        } catch {
          // ignore stale stop
        }
        return;
      }
    } catch (err: any) {
      const name = String(err?.name || "");
      const message = String(err?.message || "Camera could not be started.");
      let diagnostic: ScanDiagnostic;
      if (
        name.includes("NotAllowed") ||
        name.includes("Permission") ||
        name.includes("Security")
      ) {
        diagnostic = {
          code: "CAMERA_PERMISSION",
          title: "Camera Permission Denied",
          message,
          hint: "Allow camera access in the browser address bar, then retry.",
        };
      } else if (name.includes("NotFound") || name.includes("Devices")) {
        diagnostic = {
          code: "NO_CAMERA",
          title: "No Camera Found",
          message,
          hint: "Connect a camera or use a device with a rear camera.",
        };
      } else if (name.includes("NotReadable") || name.includes("TrackStart")) {
        diagnostic = {
          code: "CAMERA_IN_USE",
          title: "Camera In Use",
          message,
          hint: "Close other apps using the camera, then retry.",
        };
      } else {
        diagnostic = {
          code: "CAMERA_ERROR",
          title: "Camera Error",
          message,
          hint: "Retry, or reload the page if the problem continues.",
        };
      }
      showScanDiagnostic(diagnostic);
      showToast("error", diagnostic.title, diagnostic.message);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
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
  }, [startScanner]);
  const processScan = async (decodedText: string, lockAlreadyHeld = false) => {
    const qrText = String(decodedText || "").trim();
    if (!qrText) return;
    if (
      !lockAlreadyHeld &&
      (isProcessingRef.current || previewOpenRef.current)
    ) {
      return;
    }
    isProcessingRef.current = true;
    verifiedQrRef.current = null;

    setLoading(true);
    clearScanDiagnostic();

    try {
      // The backend opens the opaque QR envelope, verifies its cryptography, and only then exposes order details.
      const verifyRes = await fetch(`${API_BASE}/api/orders/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ qr: qrText }),
      });
      const verifyData = await verifyRes.json();

      if (!verifyRes.ok || !verifyData.isValid) {
        const message = verifyData.message || "Invalid or Tampered Receipt";
        showScanDiagnostic({
          code: verifyData.code || "INVALID_RECEIPT",
          title: "Security Alert",
          message,
          hint: "Escalate to an administrator. Dismiss this message to scan another receipt.",
        });
        setTamperDiffs([]);
        setSignedSnapshot(null);
        showToast("error", "Security Alert", message);
        isProcessingRef.current = false;
        setLoading(false);
        return;
      }

      const groupId = String(verifyData.group_id ?? "");
      if (isGroupBlocked(Number(groupId))) {
        showScanDiagnostic({
          code: "BLOCKED_RECEIPT",
          title: "Blocked Receipt",
          message: "This receipt was previously flagged as tampered and is blocked.",
          hint: "Escalate to an administrator. It will not appear in Order Management.",
        });
        showToast("error", "Blocked Receipt", "Tampered receipts cannot be processed.");
        isProcessingRef.current = false;
        setLoading(false);
        return;
      }

      // Re-send the exact raw QR; confirm-scan verifies it again inside a DB transaction.
      verifiedQrRef.current = qrText;
      const res = await fetch(`${API_BASE}/api/orders/scan-preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ qr: qrText }),
      });
      const data = await res.json();

      if (!res.ok) {
        const diagnostic = mapScanError(data.code, data.message || "Failed to process order.");
        showScanDiagnostic(diagnostic);
        showToast("error", diagnostic.title, diagnostic.message);
        isProcessingRef.current = false;
      } else {
        previewOpenRef.current = true;
        setPreviewData(data.group);
        setPreviewUser(data.user || null);
        setEditedItems(data.items);
        setManualQr("");
        showToast("success", "Receipt Verified!", `Loaded receipt for ${data.user?.full_name || "Student"}`);
      }
    } catch (error: any) {
      showScanDiagnostic({
        code: "NETWORK_ERROR",
        title: "Connection Error",
        message: error?.message || "Could not reach the server.",
        hint: "Check the network connection and retry the scan.",
      });
      showToast("error", "Connection Error", "Could not reach server.");
      isProcessingRef.current = false;
    } finally {
      setLoading(false);
    }
  };

  const handleQrFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || previewOpenRef.current) {
      return;
    }

    isProcessingRef.current = true;
    setLoading(true);
    clearScanDiagnostic();

    try {
      const decodedText = await scanQrImageFile(file);
      if (!decodedText.trim()) {
        throw new Error("No readable QR code was found in that image.");
      }
      await processScan(decodedText, true);
    } catch (error: any) {
      const diagnostic: ScanDiagnostic = {
        code: "QR_IMAGE_FAILED",
        title: "QR Not Found",
        message:
          error?.message ||
          "No readable QR code was found in that image. Try a clearer screenshot.",
        hint: "Use a sharp image that contains the full QR code, or paste the QR text below.",
      };
      showScanDiagnostic(diagnostic);
      showToast("error", diagnostic.title, diagnostic.message);
      isProcessingRef.current = false;
    } finally {
      event.target.value = "";
      setLoading(false);
    }
  };

  const handleManualScan = () => {
    const qrText = manualQr.trim();
    if (!qrText) {
      showToast("error", "QR Text Required", "Paste the QR text before scanning.");
      return;
    }
    void processScan(qrText);
  };

  const handleEditQty = (id: number, newQty: number) => {
    if (newQty < 1) return;
    setEditedItems((prev) =>
      prev.map((item) => {
        if (item.id === id) {
          const pricePerItem =
            Number(item.price) ||
            Number(item.total_price) / Number(item.quantity);
          return {
            ...item,
            quantity: newQty,
            total_price: pricePerItem * newQty,
          };
        }
        return item;
      }),
    );
  };

  const handleRemoveItem = (id: number) => {
    setEditedItems((prev) => prev.filter((item) => item.id !== id));
  };

  const handleConfirmPayment = async () => {
    if (editedItems.length === 0)
      return showToast("error", "Empty Receipt", "Add at least one item.");

    const groupId = Number(previewData?.id);
    if (!Number.isInteger(groupId))
      return showToast("error", "Invalid Receipt", "Order group is missing.");

    if (isGroupBlocked(groupId)) {
      closeModal();
      return showToast(
        "error",
        "Receipt Blocked",
        "Tampered orders cannot be recorded in Order Management.",
      );
    }

    const items = editedItems.map((item) => ({
      id: Number(item.id),
      product_id: Number(item.product_id),
      quantity: Number(item.quantity),
      total_price: Number(item.total_price),
    }));

    const hasInvalidItem = items.some(
      (item) =>
        !Number.isInteger(item.id) ||
        item.id < 1 ||
        !Number.isInteger(item.product_id) ||
        item.product_id < 1 ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1 ||
        !Number.isFinite(item.total_price),
    );
    if (hasInvalidItem)
      return showToast(
        "error",
        "Invalid Receipt",
        "One or more items have invalid details.",
      );

    setLoading(true);

    try {
      const res = await fetch(
        `${API_BASE}/api/orders/confirm-scan`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            qr: verifiedQrRef.current,
            items,
            expected_status: previewData?.status || "Pending",
          }),
        },
      );

      const data = await res.json();
      if (!res.ok) {
        closeModal();
        const diagnostic = mapScanError(
          data.code,
          data.message || "Could not confirm payment.",
        );
        showScanDiagnostic(diagnostic);
        showToast("error", diagnostic.title, diagnostic.message);
        return;
      }

      clearScanDiagnostic();

      // ✅ Show Green Success Screen
      setSuccessData({
        groupId,
        student: previewData.user_id,
        total: items.reduce((sum, item) => sum + item.total_price, 0),
      });

      showToast(
        "success",
        "Payment Confirmed",
        "Order is now Processing. Stock deducted.",
      );

      previewOpenRef.current = false;
      setPreviewData(null);
      verifiedQrRef.current = null;

      setTimeout(() => {
        setSuccessData(null);
        isProcessingRef.current = false;
      }, 4000);
    } catch (error: any) {
      closeModal();
      showScanDiagnostic({
        code: "CONFIRM_FAILED",
        title: "Confirmation Failed",
        message: error?.message || "Could not confirm payment.",
        hint: "Retry the scan. No stock was deducted for a failed confirmation.",
      });
      showToast("error", "Confirmation Failed", error.message);
      isProcessingRef.current = false;
    } finally {
      setLoading(false);
    }
  };

  const closeModal = () => {
    previewOpenRef.current = false;
    setPreviewData(null);
    setPreviewUser(null);
    setEditedItems([]);
    setManualQr("");
    verifiedQrRef.current = null;
    isProcessingRef.current = false;
  };

  const calculateTotal = () => {
    return editedItems.reduce((sum, item) => sum + Number(item.total_price), 0);
  };

  const renderDiffRow = (d: any, i: number) => {
    let displayField = d.field;

    if (d.field.startsWith("items.")) {
      const parts = d.field.split(".");
      const itemIndex = parseInt(parts[1]);
      const property = parts[2];

      let productName = `Item #${itemIndex + 1}`;
      if (
        signedSnapshot &&
        signedSnapshot.items &&
        signedSnapshot.items[itemIndex]
      ) {
        productName = signedSnapshot.items[itemIndex].name;
        if (signedSnapshot.items[itemIndex].size) {
          productName += ` (${signedSnapshot.items[itemIndex].size})`;
        }
      }

      const propLabel =
        property === "quantity"
          ? "Quantity"
          : property === "subtotal"
            ? "Subtotal"
            : property === "unit_price"
              ? "Unit Price"
              : property === "name"
                ? "Product Name"
                : property;

      displayField = `${productName} - ${propLabel}`;
    } else if (d.field === "total") {
      displayField = "Total Amount";
    } else if (d.field === "user_id") {
      displayField = "Student ID";
    } else if (d.field === "full_name") {
      displayField = "Student Name";
    } else if (d.field === "username") {
      displayField = "Student Username";
    }

    return (
      <tr key={i}>
        <td>
          <strong>{displayField}</strong>
        </td>
        <td className="diff-old">{d.signed}</td>
        <td className="diff-new">{d.current}</td>
      </tr>
    );
  };

  return (
    <div className="orders-container">
      <div className="toast-container">
        {toasts.map((t) => (
          <Toast key={t.id} toast={t} onClose={removeToast} />
        ))}
      </div>

      <div className="orders-sidebar">
        <div className="orders-sidebar-header">
          <img src={logo} alt="LCC Logo" className="orders-sidebar-logo" />
          <div>
            <div className="orders-sidebar-title">LCC Admin</div>
            <div className="orders-sidebar-subtitle">Merchandise System</div>
          </div>
        </div>
        <nav className="orders-sidebar-nav">
          <div
            className="orders-nav-item"
            onClick={() => navigate("/admin-dashboard")}
          >
            <LayoutDashboard size={20} /> <span>Dashboard</span>
          </div>
          <div
            className="orders-nav-item"
            onClick={() => navigate("/inventory")}
          >
            <Package size={20} /> <span>Inventory</span>
          </div>
          <div className="orders-nav-item" onClick={() => navigate("/orders")}>
            <ShoppingCart size={20} /> <span>Orders</span>
          </div>
          <div className="orders-nav-item active">
            <QrCode size={20} /> <span>QR Scanner</span>
          </div>
          <div className="orders-nav-item" onClick={() => navigate("/users")}>
            <Users size={20} /> <span>Users</span>
          </div>
          <div
            className="orders-nav-item"
            onClick={() => navigate("/analytics")}
          >
            <BarChart3 size={20} /> <span>Analytics</span>
          </div>
          <div
            className="orders-nav-item"
            onClick={() => navigate("/settings")}
          >
            <Settings size={20} /> <span>Settings</span>
          </div>
        </nav>
        <div
          className="orders-sidebar-footer"
          onClick={() => {
            localStorage.clear();
            navigate("/login");
          }}
        >
          <LogOut size={20} /> <span>Logout</span>
        </div>
      </div>

      <div className="orders-main-content">
        <div className="orders-header">
          <div>
            <h1 className="orders-header-title">QR Scanner</h1>
            <p className="orders-last-updated">
              Scan the student QR, or use an image or pasted QR text when the
              camera cannot read it.
            </p>
          </div>
        </div>

        <div className="scanner-content-wrapper">
          <div className="scanner-card">
            <div className="scanner-card-header">
              <h2 className="scanner-title">Scan Student QR Code</h2>
            </div>

            <div className="camera-container">
              <div id="reader"></div>

              {!previewData && !scanError && !loading && !successData && (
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

              {scanError && (
                <div
                  className="overlay-error"
                  style={{
                    background: "rgba(220, 38, 38, 0.98)",
                    padding: "20px",
                    overflowY: "auto",
                  }}
                >
                  <AlertTriangle size={60} style={{ marginBottom: "10px" }} />
                  <h3 style={{ margin: "0 0 10px 0" }}>
                    {scanDiagnostic?.title || "Scanner Issue"}
                  </h3>
                  <p
                    style={{
                      fontWeight: "bold",
                      marginBottom: "8px",
                      fontSize: "14px",
                    }}
                  >
                    {scanError}
                  </p>
                  {scanDiagnostic?.hint && (
                    <p className="scan-diagnostic-hint">{scanDiagnostic.hint}</p>
                  )}

                  {tamperDiffs.length > 0 && (
                    <div style={{ width: "100%", maxWidth: "400px" }}>
                      <div
                        style={{
                          fontSize: "12px",
                          fontWeight: "bold",
                          marginBottom: "8px",
                          textAlign: "left",
                          color: "white",
                        }}
                      >
                        DETECTED CHANGES:
                      </div>
                      <div
                        className="diff-table-wrapper"
                        style={{ background: "white", textAlign: "left" }}
                      >
                        <table className="diff-table">
                          <thead>
                            <tr>
                              <th>Field</th>
                              <th>Signed Value</th>
                              <th>Current Value</th>
                            </tr>
                          </thead>
                          <tbody>
                            {tamperDiffs.map((d, i) => renderDiffRow(d, i))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  <div className="scan-diagnostic-actions">
                    <button
                      type="button"
                      onClick={() => {
                        clearScanDiagnostic();
                        closeModal();
                        startScanner();
                      }}
                    >
                      <RefreshCw size={14} /> Retry
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        clearScanDiagnostic();
                        closeModal();
                      }}
                    >
                      <X size={14} /> Dismiss
                    </button>
                  </div>
                </div>
              )}

              {loading && !scanError && !successData && (
                <div className="overlay-loading">
                  <RefreshCw
                    size={60}
                    style={{ animation: "spin 1s linear infinite" }}
                  />
                  <h3>Processing...</h3>
                </div>
              )}

              {successData && (
                <div
                  className="overlay-success"
                  style={{
                    background: "rgba(16, 185, 129, 0.98)",
                    padding: "30px",
                    textAlign: "center",
                  }}
                >
                  <CheckCircle size={80} style={{ marginBottom: "15px" }} />
                  <h3 style={{ margin: "0 0 10px 0" }}>PAYMENT CONFIRMED!</h3>
                  <p style={{ fontSize: "16px", fontWeight: "bold" }}>
                    Order #GRP-{String(successData.groupId).padStart(3, "0")}
                  </p>
                  <p style={{ fontSize: "14px" }}>
                    Total: ₱{successData.total.toLocaleString()}
                  </p>
                  <p
                    style={{
                      fontSize: "13px",
                      marginTop: "10px",
                      opacity: 0.9,
                    }}
                  >
                    Order is now Processing. Stock deducted.
                  </p>
                </div>
              )}
            </div>
            <p className="scanner-help-text">
Keep the full QR in view. Alignment is flexible. If the camera cannot read
it, upload a QR image or paste the QR text.
            </p>

            <div className="scanner-tools">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="scanner-file-input"
                onChange={handleQrFile}
              />
              <button
                type="button"
                className="scanner-tool-button"
                onClick={() => fileInputRef.current?.click()}
                disabled={loading || !!previewData}
              >
                <Upload size={16} /> Upload QR image
              </button>

              <form
                className="scanner-manual-form"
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
                  disabled={loading || !!previewData}
                  aria-label="Paste QR text"
                />
                <button
                  type="submit"
                  className="scanner-tool-button scanner-tool-button-primary"
                  disabled={loading || !!previewData || !manualQr.trim()}
                >
                  Use QR text
                </button>
              </form>
            </div>
          </div>
        </div>
      </div>

      {previewData && (
        <div className="modal-overlay" onClick={closeModal}>
          <div className="receipt-modal" onClick={(e) => e.stopPropagation()}>
            <button className="modal-close" onClick={closeModal}>
              <X size={20} />
            </button>

            <div className="receipt">
              <div className="receipt-header">
                <img src={logo} alt="LCC Logo" className="receipt-logo" />
                <div className="receipt-header-text">
                  <h2>ORDER RECEIPT PREVIEW</h2>
                  <p>{previewData.group_code}</p>
                </div>
              </div>

              <div className="receipt-info">
                <div className="receipt-info-row">
                  <span>Order code:</span>
                  <strong className="scanner-order-code">
                    {previewData.group_code}
                  </strong>
                </div>
                <div className="receipt-info-row">
                  <span>Student:</span>
                  <strong>{previewUser?.full_name || "Unknown student"}</strong>
                </div>
                <div className="receipt-info-row">
                  <span>Student ID:</span>
                  <strong>{previewData.user_id}</strong>
                </div>
                {previewUser?.course && (
                  <div className="receipt-info-row">
                    <span>Course:</span>
                    <strong>{previewUser.course}</strong>
                  </div>
                )}
                <div className="receipt-info-row">
                  <span>Status:</span>
                  <strong>{previewData.status}</strong>
                </div>
                <div className="receipt-info-row">
                  <span>Signature:</span>
                  <strong
                    style={{
                      color: "#059669",
                      fontSize: "11px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <ShieldCheck size={14} /> VERIFIED
                  </strong>
                </div>
              </div>

              <DownloadQrButton
                url={buildSignedQrUrl(
                  { qr_payload: verifiedQrRef.current || "" },
                  QR_SERVICE_BASE,
                )}
                filename={`order-${previewData.group_code || previewData.id || "qr"}`}
              />

              <table className="receipt-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Qty</th>
                    <th>Subtotal</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {editedItems.map((item) => (
                    <tr key={item.id}>
                      <td>
                        {item.name} ({item.size})
                      </td>
                      <td>
                        <input
                          type="number"
                          value={item.quantity}
                          onChange={(e) =>
                            handleEditQty(item.id, parseInt(e.target.value))
                          }
                          style={{
                            width: "60px",
                            padding: "5px",
                            border: "1px solid #d1d5db",
                            borderRadius: "4px",
                          }}
                        />
                      </td>
                      <td>₱{Number(item.total_price).toLocaleString()}</td>
                      <td>
                        <button
                          onClick={() => handleRemoveItem(item.id)}
                          style={{
                            background: "none",
                            border: "none",
                            color: "red",
                            cursor: "pointer",
                          }}
                        >
                          <Trash2 size={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="receipt-total">
                <span>TOTAL</span>
                <span>₱{calculateTotal().toLocaleString()}</span>
              </div>
            </div>

            <div className="receipt-actions">
              <button className="btn-close" onClick={closeModal}>
                Cancel
              </button>
              <button
                className="btn-print"
                onClick={handleConfirmPayment}
                disabled={loading}
              >
                {loading ? "Processing..." : "Confirm Payment"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Scanner;
