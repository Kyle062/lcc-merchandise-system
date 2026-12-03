import { Download } from "lucide-react";
import React, { useState } from "react";
import "./DownloadQrButton.css";

const safeFilename = (value: string): string => {
  const cleaned = String(value || "order-qr")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "order-qr";
};

const downloadQrImage = async (url: string, filename: string): Promise<void> => {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`QR download failed (${response.status})`);

  const blob = await response.blob();
  if (blob.size === 0) throw new Error("QR download returned an empty image");

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const pngName = safeFilename(filename);
  link.href = objectUrl;
  link.download = pngName.endsWith(".png") ? pngName : `${pngName}.png`;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();

  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
};

type DownloadQrButtonProps = {
  url: string;
  filename: string;
  label?: string;
  className?: string;
};

const DownloadQrButton = ({
  url,
  filename,
  label = "Download QR",
  className = "",
}: DownloadQrButtonProps) => {
  const [downloading, setDownloading] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleDownload = async () => {
    if (!url || downloading) return;
    setDownloading(true);
    setFailed(false);

    try {
      await downloadQrImage(url, filename);
    } catch (error) {
      console.error("QR download failed:", error);
      setFailed(true);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <button
      type="button"
      className={`download-qr-button ${className}`.trim()}
      onClick={handleDownload}
      disabled={!url || downloading}
      aria-label={`${label} ${filename}`}
      title={label}
    >
      <Download size={16} aria-hidden="true" />
      <span>{downloading ? "Downloading..." : failed ? "Download failed" : label}</span>
    </button>
  );
};

export default DownloadQrButton;
