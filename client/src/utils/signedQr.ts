export const buildSignedQrUrl = (group: any, qrServiceBase: string): string => {
  const qrPayload = group?.qr_payload ?? group?.qrPayload ?? "";
  if (typeof qrPayload !== "string" || !qrPayload) return "";

  const params = new URLSearchParams();
  params.set("qr", qrPayload);
  return `${qrServiceBase}/generate-qr?${params.toString()}`;
};
