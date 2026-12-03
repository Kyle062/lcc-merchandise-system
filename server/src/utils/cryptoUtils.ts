import crypto from "crypto";
import fs from "fs";
import path from "path";
import { deflateRawSync, inflateRawSync } from "zlib";
import bcrypt from "bcryptjs";
import jwt, { type JwtPayload, type SignOptions } from "jsonwebtoken";

/* =========================================================================
   CENTRAL CRYPTOGRAPHY FILE
   Location: server/src/utils/cryptoUtils.ts
   -------------------------------------------------------------------------
   Every cryptographic operation used by the running system lives here.

   Frontend pages never import this file and never receive the private key.
   Pages call backend endpoints; those endpoints call this file.
   Per-function comments below use:
      //Keyword(Page/endpoint)-definition; Crypto: algorithm and purpose.
   ========================================================================= */

/* =========================================================================
   STEP 1: PERSISTED RSA KEY PAIR
   -------------------------------------------------------------------------
   Keys are generated ONCE and saved to disk (./keys/private.pem and
   ./keys/public.pem). On every server start we try to LOAD them first.
   This ensures old receipts can still be verified after a restart.
   ========================================================================= */

const KEYS_DIR = path.join(process.cwd(), "keys");
const PRIVATE_KEY_PATH = path.join(KEYS_DIR, "private.pem");
const PUBLIC_KEY_PATH = path.join(KEYS_DIR, "public.pem");

//Keyword(server startup, OrderController, auth cryptography)-Loads or creates persistent RSA keys; Crypto: RSA-2048, PKCS8 private key, SPKI public key, file mode 0600; private key stays server-side.
const ensureKeysExist = (): { privateKey: string; publicKey: string } => {
  if (!fs.existsSync(KEYS_DIR)) {
    fs.mkdirSync(KEYS_DIR, { recursive: true });
  }

  if (fs.existsSync(PRIVATE_KEY_PATH) && fs.existsSync(PUBLIC_KEY_PATH)) {
    // Restrict private-key access to the backend user where the OS supports it.
    try {
      fs.chmodSync(PRIVATE_KEY_PATH, 0o600);
    } catch {
      // Windows ACLs are managed separately; never expose the key over HTTP.
    }
    return {
      privateKey: fs.readFileSync(PRIVATE_KEY_PATH, "utf8"),
      publicKey: fs.readFileSync(PUBLIC_KEY_PATH, "utf8"),
    };
  }

  console.log("🔑 Generating new RSA key pair (first run only)...");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  fs.writeFileSync(PRIVATE_KEY_PATH, privateKey, { mode: 0o600 });
  fs.writeFileSync(PUBLIC_KEY_PATH, publicKey);
  console.log("🔑 RSA keys saved to ./keys/");

  return { privateKey, publicKey };
};

const { privateKey, publicKey } = ensureKeysExist();

/* =========================================================================
   STEP 2: CANONICAL STRINGIFICATION
   -------------------------------------------------------------------------
   Recursively sorts object keys and removes whitespace, so the same object
   ALWAYS produces the same string. Critical for signing.
   ========================================================================= */

//Keyword(buildCanonicalString)-Recursively sorts keys before signing; Crypto: no primitive, deterministic canonicalization support.
const sortValue = (value: any): any => {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.keys(value)
      .sort()
      .reduce((acc: any, key) => {
        acc[key] = sortValue(value[key]);
        return acc;
      }, {});
  }
  return value;
};

//Keyword(OrderController.placeOrder, Scanner.tsx, Orders.tsx)-Creates exact bytes for signing and verification; Crypto: recursive key sort + JSON, then SHA-256 digest inside RSA-SHA256; no whitespace.
export const buildCanonicalString = (payload: any): string => {
  return JSON.stringify(sortValue(payload));
};

/* =========================================================================
   STEP 3: ORDER SNAPSHOT BUILDER
   -------------------------------------------------------------------------
   Single source of truth for what gets signed. Used by:
     - placeOrder()           → to sign at checkout
     - verifyReceiptSignature → to recompute + compare
   Any field added here will automatically be protected.
   ========================================================================= */

export interface OrderSnapshotItem {
  product_id: number;
  name: string;
  size: string | null;
  course: string | null;
  quantity: number;
  unit_price: number;
  subtotal: number;
}

export interface OrderSnapshot {
  group_id: number;
  group_code: string;
  user_id: number;
  username: string;
  full_name: string | null;
  email: string;
  course: string | null;
  timestamp: string;
  total: number;
  items: OrderSnapshotItem[];
}

//Keyword(OrderController.placeOrder, ensureGroupQrPayload, Scanner.tsx)-Defines protected fields before signing; Crypto: no primitive; output is canonicalized, hashed, signed, encrypted.
export const buildOrderSnapshot = (input: {
  group_id: number;
  group_code: string;
  user: {
    id: number;
    username: string;
    full_name: string | null;
    email: string;
    course: string | null;
  };
  items: Array<{
    product_id: number;
    name: string;
    size: string | null;
    course: string | null;
    quantity: number;
    unit_price: number;
  }>;
  timestamp: string;
}): OrderSnapshot => {
  const items: OrderSnapshotItem[] = input.items
    .map((i) => ({
      product_id: i.product_id,
      name: i.name,
      size: i.size,
      course: i.course,
      quantity: i.quantity,
      unit_price: Number(i.unit_price),
      subtotal: Number((i.unit_price * i.quantity).toFixed(2)),
    }))
    // stable order so two runs produce the same array order
    .sort((a, b) => a.product_id - b.product_id);

  const total = Number(
    items.reduce((sum, i) => sum + i.subtotal, 0).toFixed(2),
  );

  return {
    group_id: input.group_id,
    group_code: input.group_code,
    user_id: input.user.id,
    username: input.user.username,
    full_name: input.user.full_name,
    email: input.user.email,
    course: input.user.course,
    timestamp: input.timestamp,
    total,
    items,
  };
};

/* =========================================================================
   STEP 4: SIGN / VERIFY (existing public API preserved)
   ========================================================================= */

//Keyword(OrderController.placeOrder, ensureGroupQrPayload, orderController.createSignedReceiptEnvelope)-Signs exact canonical JSON; Crypto: RSA-SHA256, RSASSA-PKCS1-v1.5 padding, RSA-2048 private key, SHA-256 digest, hex signature.
export const signReceipt = (data: string): string => {
  const sign = crypto.createSign("SHA256");
  sign.update(data);
  sign.end();
  return sign.sign(privateKey, "hex");
};

//Keyword(Scanner.tsx POST /api/orders/verify, orderController.compareReceiptForTailor POST /api/orders/verify-tailor, Orders.tsx POST /api/orders/verify-stored, orderController.verifySignedReceiptAgainstGroup)-Checks signatures with public key only; Crypto: RSA-SHA256, RSASSA-PKCS1-v1.5, RSA-2048 public key, hex/base64/base64url signature.
export const verifyReceipt = (data: string, signature: string): boolean => {
  const verifyWithEncoding = (
    encoding: "hex" | "base64" | "base64url",
  ): boolean => {
    try {
      const verify = crypto.createVerify("SHA256");
      verify.update(data);
      verify.end();
      return verify.verify(publicKey, signature, encoding);
    } catch {
      return false;
    }
  };

  // Node.js emits hex. Accept base64 variants at the boundary for interoperable QR readers.
  return (
    verifyWithEncoding("hex") ||
    verifyWithEncoding("base64") ||
    verifyWithEncoding("base64url")
  );
};

/* =========================================================================
   STEP 4B: OPAQUE, ENCRYPTED QR ENVELOPE
   -------------------------------------------------------------------------
   A QR receipt is a self-contained envelope, not readable order JSON.

   Issuing:
     1. Canonical JSON is hashed with SHA-256.
     2. The canonical JSON is compressed, encrypted with a fresh AES-256-GCM key,
        and the GCM authentication tag is kept with the ciphertext.
     3. The AES key is wrapped with RSA-2048 OAEP-SHA256 using the public key.
     4. The canonical JSON is signed with RSA-SHA256 using the private key.
     5. The QR carries only the opaque envelope. It has no plaintext user data.

   Verifying:
     1. RSA private key unwraps the AES key.
     2. AES-256-GCM decrypts and authenticates the compressed payload.
     3. SHA-256 digest and RSA-SHA256 signature are both verified.
     4. Only the embedded group id is used to locate the stored order record.
   ========================================================================= */

const ENVELOPE_PREFIX = "LCCQR1.";
const MAX_ENVELOPE_CHARS = 16_000;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const RSA_SIGNATURE_BYTES = 256;
const SHA256_BYTES = 32;

interface ReceiptEnvelopeBody {
  v: number;
  k: string;
  i: string;
  t: string;
  h: string;
  s: string;
  d: string;
}

export interface OpenedReceiptEnvelope {
  dataCanonical: string;
  signature: string;
  digest: string;
  payload: any;
}

//Keyword(buildReceiptEnvelope, openReceiptEnvelope, orderController)-Encodes binary envelope/signature fields; Crypto: base64url without padding.
const toBase64Url = (value: Buffer): string => value.toString("base64url");

//Keyword(openReceiptEnvelope)-Validates and decodes an opaque QR field; Crypto: base64url; rejects invalid characters/empty fields.
const decodeBase64UrlPart = (value: unknown, label: string): Buffer => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new Error(`Invalid ${label}`);
  }

  const decoded = Buffer.from(value, "base64url");
  if (decoded.length === 0) throw new Error(`Invalid ${label}`);
  return decoded;
};

//Keyword(buildReceiptEnvelope)-Accepts existing signature encodings and stores signature bytes in envelope; Crypto: 256-byte RSA-SHA256 signature; hex/base64/base64url.
const normalizeSignatureBytes = (signature: string): Buffer => {
  const value = String(signature || "").trim();
  if (!value) throw new Error("Missing receipt signature");

  if (/^[0-9a-f]{512}$/i.test(value)) {
    return Buffer.from(value, "hex");
  }

  const urlSafe = Buffer.from(value, "base64url");
  if (urlSafe.length === RSA_SIGNATURE_BYTES) return urlSafe;

  const standard = Buffer.from(value, "base64");
  if (standard.length === RSA_SIGNATURE_BYTES) return standard;

  throw new Error("Invalid receipt signature");
};

/**
 * Wrap canonical JSON in the opaque QR envelope.
 * `signature` is the existing RSA-SHA256 signature over `dataCanonical`.
 */
//Keyword(orderController.createSignedReceiptEnvelope, Shop.tsx, TrackOrders.tsx, Orders.tsx)-Builds opaque QR stored in qr_payload; Crypto: raw-DEFLATE-9; random AES-256-GCM key/IV/tag; RSA-OAEP-SHA256 key wrap; SHA-256 digest; base64url; LCCQR1.
export const buildReceiptEnvelope = (
  dataCanonical: string,
  signature: string,
): string => {
  const signatureBytes = normalizeSignatureBytes(signature);
  const aesKey = crypto.randomBytes(AES_KEY_BYTES);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const compressed = deflateRawSync(Buffer.from(dataCanonical, "utf8"), {
    level: 9,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(compressed),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  const wrappedKey = crypto.publicEncrypt(
    {
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    aesKey,
  );

  const digest = crypto
    .createHash("sha256")
    .update(dataCanonical, "utf8")
    .digest();

  const body: ReceiptEnvelopeBody = {
    v: 1,
    k: toBase64Url(wrappedKey),
    i: toBase64Url(iv),
    t: toBase64Url(authTag),
    h: toBase64Url(digest),
    s: toBase64Url(signatureBytes),
    d: toBase64Url(ciphertext),
  };

  return `${ENVELOPE_PREFIX}${toBase64Url(
    Buffer.from(JSON.stringify(body), "utf8"),
  )}`;
};

/** Sign canonical JSON and return both the signature and the opaque QR envelope. */
//Keyword(OrderController.placeOrder, ensureGroupQrPayload)-Returns stored RSA-SHA256 signature + opaque QR token; Crypto: sign canonical JSON first, then AES-256-GCM encrypt + RSA-OAEP-SHA256 wrap AES key.
export const createSignedReceiptEnvelope = (
  dataCanonical: string,
): { signature: string; qrPayload: string } => {
  const signature = signReceipt(dataCanonical);
  return {
    signature,
    qrPayload: buildReceiptEnvelope(dataCanonical, signature),
  };
};

/**
 * Open, decrypt, authenticate, and verify an opaque QR envelope.
 * Any malformed, altered, truncated, or wrongly signed envelope throws.
 */
//Keyword(Scanner.tsx POST /api/orders/verify + /scan-preview + /confirm-scan, orderController.compareReceiptForTailor POST /api/orders/verify-tailor, Orders.tsx POST /api/orders/verify-stored)-Decrypts/authenticates/verifies scanned QR; Crypto: base64url; RSA-OAEP-SHA256 unwrap; AES-256-GCM decrypt/tag; raw-DEFLATE inflate; SHA-256 timingSafeEqual; RSA-SHA256 verify; canonical JSON; orderController checks DB snapshot.
export const openReceiptEnvelope = (rawQr: string): OpenedReceiptEnvelope => {
  if (typeof rawQr !== "string") throw new Error("Invalid receipt");
  const raw = rawQr.trim();

  if (
    !raw.startsWith(ENVELOPE_PREFIX) ||
    raw.length <= ENVELOPE_PREFIX.length ||
    raw.length > MAX_ENVELOPE_CHARS
  ) {
    throw new Error("Invalid receipt");
  }

  const encodedBody = raw.slice(ENVELOPE_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encodedBody)) {
    throw new Error("Invalid receipt");
  }

  let body: ReceiptEnvelopeBody;
  try {
    body = JSON.parse(
      Buffer.from(encodedBody, "base64url").toString("utf8"),
    ) as ReceiptEnvelopeBody;
  } catch {
    throw new Error("Invalid receipt");
  }

  if (!body || body.v !== 1) throw new Error("Invalid receipt");

  const wrappedKey = decodeBase64UrlPart(body.k, "wrapped key");
  const iv = decodeBase64UrlPart(body.i, "initialization vector");
  const authTag = decodeBase64UrlPart(body.t, "authentication tag");
  const expectedDigest = decodeBase64UrlPart(body.h, "digest");
  const signatureBytes = decodeBase64UrlPart(body.s, "signature");
  const ciphertext = decodeBase64UrlPart(body.d, "ciphertext");

  if (
    wrappedKey.length !== RSA_SIGNATURE_BYTES ||
    iv.length !== GCM_IV_BYTES ||
    authTag.length !== GCM_TAG_BYTES ||
    expectedDigest.length !== SHA256_BYTES ||
    signatureBytes.length !== RSA_SIGNATURE_BYTES
  ) {
    throw new Error("Invalid receipt");
  }

  const aesKey = crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    wrappedKey,
  );

  if (aesKey.length !== AES_KEY_BYTES) throw new Error("Invalid receipt");

  let dataCanonical: string;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
    decipher.setAuthTag(authTag);
    const compressed = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    dataCanonical = inflateRawSync(compressed, {
      maxOutputLength: 1_000_000,
    }).toString("utf8");
  } catch {
    throw new Error("Invalid receipt");
  }

  const actualDigest = crypto
    .createHash("sha256")
    .update(dataCanonical, "utf8")
    .digest();

  if (
    actualDigest.length !== expectedDigest.length ||
    !crypto.timingSafeEqual(actualDigest, expectedDigest)
  ) {
    throw new Error("Invalid receipt");
  }

  const signature = toBase64Url(signatureBytes);
  if (!verifyReceipt(dataCanonical, signature)) {
    throw new Error("Invalid receipt");
  }

  let payload: any;
  try {
    payload = JSON.parse(dataCanonical);
  } catch {
    throw new Error("Invalid receipt");
  }

  // Reject alternate but equivalent JSON spellings. The stored snapshot and QR
  // must always use the same canonical serialization.
  if (buildCanonicalString(payload) !== dataCanonical) {
    throw new Error("Invalid receipt");
  }

  return {
    dataCanonical,
    signature,
    digest: toBase64Url(actualDigest),
    payload,
  };
};

/* =========================================================================
   STEP 5: FIELD-LEVEL DIFF
   -------------------------------------------------------------------------
   Compares the stored snapshot (what was signed at checkout) against the
   live snapshot (rebuilt from the DB right now). Returns a flat list of
   every field that changed — which the frontend renders as a table.
   ========================================================================= */

export interface SnapshotDiff {
  field: string;
  signed: any;
  current: any;
}

//Keyword(diffSnapshots)-Compares original signed snapshot with current snapshot; Crypto: no primitive; numeric/string/null normalization.
const compareValues = (
  pathStr: string,
  a: any,
  b: any,
  diffs: SnapshotDiff[],
) => {
  // Treat null/undefined as equivalent
  const aNorm = a === undefined ? null : a;
  const bNorm = b === undefined ? null : b;

  if (
    aNorm !== null &&
    bNorm !== null &&
    typeof aNorm === "object" &&
    typeof bNorm === "object"
  ) {
    const allKeys = new Set([
      ...Object.keys(aNorm || {}),
      ...Object.keys(bNorm || {}),
    ]);
    for (const key of allKeys) {
      compareValues(`${pathStr}.${key}`, aNorm?.[key], bNorm?.[key], diffs);
    }
    return;
  }

  if (Array.isArray(aNorm) && Array.isArray(bNorm)) {
    const max = Math.max(aNorm.length, bNorm.length);
    for (let i = 0; i < max; i++) {
      compareValues(`${pathStr}[${i}]`, aNorm[i], bNorm[i], diffs);
    }
    return;
  }

  // Numeric compare (avoid "300" vs 300 false positives)
  const aNum = typeof aNorm === "number" ? aNorm : Number(aNorm);
  const bNum = typeof bNorm === "number" ? bNorm : Number(bNorm);
  const bothNumeric =
    !isNaN(aNum) &&
    !isNaN(bNum) &&
    aNorm !== null &&
    bNorm !== null &&
    aNorm !== "" &&
    bNorm !== "";

  const equal = bothNumeric ? Number(aNum) === Number(bNum) : aNorm === bNorm;

  if (!equal) {
    diffs.push({ field: pathStr, signed: aNorm, current: bNorm });
  }
};

//Keyword(Scanner.tsx, Orders.tsx)-Shows field-level differences when a signed snapshot changes; Crypto: no primitive; no current active caller in server routes.
export const diffSnapshots = (
  signedSnapshot: OrderSnapshot | null,
  liveSnapshot: OrderSnapshot,
): SnapshotDiff[] => {
  const diffs: SnapshotDiff[] = [];

  if (!signedSnapshot) {
    diffs.push({
      field: "snapshot",
      signed: "(missing — no snapshot was recorded at checkout)",
      current: "(present)",
    });
    return diffs;
  }

  compareValues("snapshot", signedSnapshot, liveSnapshot, diffs);

  // Cleaner field names for display
  return diffs.map((d) => ({
    ...d,
    field: d.field.replace(/^snapshot\./, ""),
  }));
};

/* =========================================================================
   STEP 7: AUTHENTICATION CRYPTOGRAPHY
   -------------------------------------------------------------------------
   Passwords use one-way bcrypt hashes. Sessions use signed JWTs. The client
   receives only the token; signing secrets and password hashes stay on server.
   ========================================================================= */

//Keyword(Login.tsx POST /api/auth/login)-Compares submitted password with stored hash; Crypto: bcrypt compare against one-way bcrypt hash.
export const verifyPassword = async (
  plainPassword: string,
  storedHash: string,
): Promise<boolean> => {
  if (!plainPassword || !storedHash) return false;
  return bcrypt.compare(plainPassword, storedHash);
};

//Keyword(SignUp.tsx POST /api/auth/register, Users.tsx POST /api/users, authController.createUserByAdmin)-Hashes new account passwords before DB storage; Crypto: bcrypt cost 10, one-way, not reversible.
export const hashPassword = async (plainPassword: string): Promise<string> =>
  bcrypt.hash(plainPassword, 10);

//Keyword(Login.tsx POST /api/auth/login)-Issues JWT returned by login; Crypto: JWT signed token, HS256 by jsonwebtoken default, payload id/role, expiry 1d, JWT_SECRET env or secret fallback.
export const createSessionToken = (
  payload: { id: number; role: string },
  expiresIn: SignOptions["expiresIn"] = "1d",
): string =>
  jwt.sign(payload, process.env.JWT_SECRET || "secret", {
    expiresIn,
  });

//Keyword(authMiddleware.protect, every protected API page/endpoint)-Verifies JWT Authorization Bearer token; Crypto: JWT verification, HS256 by jsonwebtoken default, same JWT_SECRET env or secret fallback; expiry checked.
export const verifySessionToken = (token: string): string | JwtPayload =>
  jwt.verify(token, process.env.JWT_SECRET || "secret");

//Keyword(OrderController.placeOrder)-Generates public non-sequential order code; Crypto: crypto.randomUUID cryptographically secure randomness; not a digital signature.
export const generateGroupCode = (): string => `LCC-ORDER-${crypto.randomUUID()}`;

//Keyword(orderController.compareReceiptForTailor POST /api/orders/verify-tailor, Orders.tsx)-Compares QR copies without exposing raw admin QR; Crypto: SHA-256 UTF-8, lowercase hex truncated to first 16 chars, uppercase + 4-char grouping; display only, not full authentication.
export const fingerprintQrPayload = (rawQr: string): string => {
  const value = String(rawQr || "").trim();
  if (!value) return "";

  const digest = crypto
    .createHash("sha256")
    .update(value, "utf8")
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();

  return digest.match(/.{1,4}/g)?.join(" ") || digest;
};
