export const buildSignedQrUrl = (group: any, qrServiceBase: string): string => {
  const payload = group?.payload_snapshot ?? group?.payloadSnapshot ?? "";
  const signature = group?.digital_signature ?? group?.digitalSignature ?? "";
  const data = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (!data || !signature) return "";

  const params = new URLSearchParams();
  params.set("data", data);
  params.set("sig", String(signature));
  return `${qrServiceBase}/generate-qr?${params.toString()}`;
};
