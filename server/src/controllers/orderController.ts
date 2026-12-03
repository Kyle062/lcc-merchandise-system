import { Request, Response } from "express";
import { randomUUID } from "crypto";
import db from "../config/db";
import {
  signReceipt,
  verifyReceipt,
  buildOrderSnapshot,
  buildCanonicalString,
  OrderSnapshot,
} from "../utils/cryptoUtils";
import {
  buildDateClause,
  parseList,
  parsePositiveInt,
  parseSort,
  resolvePeriod,
} from "../utils/queryUtils";

const MANAGEABLE_STATUSES = [
  "Pending",
  "Processing",
  "In Tailoring",
  "Ready for Pickup",
  "Completed",
  "Cancelled",
  "Refunded",
] as const;

const STATUS_TRANSITIONS: Record<string, string[]> = {
  Pending: ["Processing", "Cancelled"],
  Processing: ["In Tailoring", "Ready for Pickup", "Completed", "Cancelled"],
  "In Tailoring": ["Processing", "Ready for Pickup", "Completed", "Cancelled"],
  "Ready for Pickup": ["Processing", "Completed", "Cancelled"],
  Completed: [],
  Cancelled: [],
  Refunded: [],
};

const STOCK_DEDUCTED_STATUSES = new Set([
  "Processing",
  "In Tailoring",
  "Ready for Pickup",
  "Completed",
]);

const normalizeItemKey = (items: any[]) =>
  items
    .map((item) => `${Number(item.product_id)}:${Number(item.quantity)}`)
    .sort()
    .join("|");

const restoreGroupStock = async (conn: any, groupId: string | number) => {
  const [orderRows]: any = await conn.query(
    `SELECT o.product_id, o.quantity, p.name
     FROM orders o
     JOIN products p ON o.product_id = p.id
     WHERE o.group_id = ?`,
    [groupId],
  );

  const totals = new Map<number, { quantity: number; name: string }>();
  for (const row of orderRows) {
    const productId = Number(row.product_id);
    const quantity = Number(row.quantity);
    const existing = totals.get(productId);
    totals.set(productId, {
      quantity: (existing?.quantity || 0) + quantity,
      name: row.name,
    });
  }

  for (const [productId, { quantity }] of totals) {
    const [productRows]: any = await conn.query(
      "SELECT id FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );
    if (productRows.length === 0) continue;
    await conn.query(
      "UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?",
      [quantity, productId],
    );
  }
};

// GET all orders (Admin). Filtering, sorting, and pagination are server-side.
export const getAllOrders = async (req: Request, res: Response) => {
  try {
    const search = String(req.query.search || "").trim();
    const statuses = parseList(req.query.status).filter((status) =>
      (MANAGEABLE_STATUSES as readonly string[]).includes(status),
    );
    const courses = parseList(req.query.course);
    const period = resolvePeriod(req.query as Record<string, any>);
    const sort = parseSort(
      req.query.sort,
      ["group_id", "full_name", "total_price", "status", "order_date", "course"],
      "order_date",
      "desc",
    );
    const page = parsePositiveInt(req.query.page, 1, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 10, 1, 100);

    const params: any[] = [];
    let baseWhere = "WHERE 1=1";

    if (search) {
      const like = `%${search}%`;
      baseWhere += ` AND (
        g.group_code LIKE ? OR CAST(g.id AS CHAR) LIKE ? OR u.full_name LIKE ?
        OR u.username LIKE ? OR u.course LIKE ? OR p.name LIKE ?
      )`;
      params.push(like, like, like, like, like, like);
    }

    baseWhere += buildDateClause("g.created_at", period, params);

    const statusParams = [...params];
    let statusWhere = baseWhere;
    if (courses.length > 0) {
      const courseClause = ` AND COALESCE(NULLIF(u.course, ''), p.course) IN (${courses
        .map(() => "?")
        .join(",")})`;
      baseWhere += courseClause;
      statusWhere += courseClause;
      params.push(...courses);
      statusParams.push(...courses);
    }

    let where = baseWhere;
    if (statuses.length > 0) {
      where += ` AND g.status IN (${statuses.map(() => "?").join(",")})`;
      params.push(...statuses);
    }

    const from = `
      FROM order_groups g
      JOIN users u ON g.user_id = u.id
      JOIN orders o ON g.id = o.group_id
      JOIN products p ON o.product_id = p.id
      ${where}
    `;

    const [countRows]: any = await db.query(
      `SELECT COUNT(DISTINCT g.id) AS total ${from}`,
      params,
    );
    const total = Number(countRows[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;

    const orderBy = sort.key === "total_price"
      ? "SUM(o.total_price)"
      : sort.key === "group_id"
        ? "g.id"
        : sort.key === "full_name"
          ? "u.full_name"
          : sort.key === "status"
            ? "g.status"
            : sort.key === "order_date"
              ? "g.created_at"
              : "u.course";

    const [groupPage]: any = await db.query(
      `SELECT g.id AS group_id
       ${from}
       GROUP BY g.id
       ORDER BY ${orderBy} ${sort.dir.toUpperCase()}
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const groupIds = groupPage.map((row: any) => Number(row.group_id));
    const [rows]: any = groupIds.length
      ? await db.query(
          `SELECT
             o.id, o.quantity, o.total_price, o.status AS item_status, o.order_date, o.group_id,
             p.id AS product_id, p.name AS product_name, p.course AS product_course, p.size AS product_size, p.price AS product_unit_price,
             u.id AS user_id, u.username, u.full_name, u.email, u.course AS user_course,
             g.status AS status, g.created_at AS group_created_at,
             g.digital_signature, g.payload_snapshot, g.group_code
           FROM orders o
           JOIN products p ON o.product_id = p.id
           JOIN users u ON o.user_id = u.id
           JOIN order_groups g ON o.group_id = g.id
           WHERE g.id IN (${groupIds.map(() => "?").join(",")})
           ORDER BY o.id ASC`,
          groupIds,
        )
      : [];

    const [statusRows]: any = await db.query(
      `SELECT g.status AS status, COUNT(DISTINCT g.id) AS total
       FROM order_groups g
       JOIN users u ON g.user_id = u.id
       JOIN orders o ON g.id = o.group_id
       JOIN products p ON o.product_id = p.id
       ${statusWhere}
       GROUP BY g.status`,
      statusParams,
    );
    const statusCounts: Record<string, number> = { All: 0 };
    for (const status of MANAGEABLE_STATUSES) statusCounts[status] = 0;
    for (const row of statusRows) {
      statusCounts[row.status] = Number(row.total);
      statusCounts.All += Number(row.total);
    }

    res.json({
      rows,
      total,
      page: safePage,
      limit,
      totalPages,
      statusCounts,
      period,
      groupOrder: groupIds,
    });
  } catch (error: any) {
    console.error("❌ getAllOrders error:", error.message);
    res
      .status(500)
      .json({ message: "Error fetching orders", details: error.message });
  }
};

// GET single order by ID
export const getOrderById = async (req: Request, res: Response) => {
  try {
    const [rows]: any = await db.query(
      `
      SELECT 
        o.*,
        p.name AS product_name,
        p.course AS product_course,
        p.price AS product_price,
        p.size AS product_size,
        u.username,
        u.full_name,
        u.email
      FROM orders o
      JOIN products p ON o.product_id = p.id
      JOIN users u ON o.user_id = u.id
      WHERE o.id = ?
    `,
      [req.params.id],
    );

    if (rows.length === 0)
      return res.status(404).json({ message: "Order not found" });
    res.json(rows[0]);
  } catch (error: any) {
    console.error("❌ getOrderById error:", error.message);
    res
      .status(500)
      .json({ message: "Error fetching order", details: error.message });
  }
};

// GET orders for current student (Grouped by Group ID)
export const getMyOrders = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user.id;
    const [rows] = await db.query(
      `
      SELECT 
        o.id, o.quantity, o.total_price, o.order_date, o.group_id,
        g.status AS status, g.group_code, g.digital_signature, g.payload_snapshot,
        p.name AS product_name, p.size AS product_size,
        r.id AS refund_id, r.status AS refund_status,
        r.reason AS refund_reason, r.refunded_at AS refunded_at,
        r.amount AS refund_amount
      FROM orders o
      JOIN products p ON o.product_id = p.id
      JOIN order_groups g ON o.group_id = g.id
      LEFT JOIN refunds r ON r.group_id = g.id AND r.status = 'approved'
      WHERE o.user_id = ?
      ORDER BY o.order_date DESC
    `,
      [userId],
    );
    res.json(rows);
  } catch (error: any) {
    console.error("❌ getMyOrders error:", error.message);
    res
      .status(500)
      .json({ message: "Error fetching orders", details: error.message });
  }
};

// Reconcile signed snapshots with the underlying order rows.
export const reconcileOrders = async (req: Request, res: Response) => {
  try {
    const from = parsePositiveInt(req.query.from, 0, 0, 1000000);
    const to = parsePositiveInt(req.query.to, from, 0, 1000000);
    const [groups]: any = await db.query(
      `SELECT id, group_code, payload_snapshot, digital_signature
       FROM order_groups
       ORDER BY id ASC`,
    );

    const groupsInRange = groups.filter((group: any) => {
      const groupId = Number(group.id);
      return Number.isFinite(groupId) && groupId >= from && groupId <= to;
    });

    const results = [];
    for (const group of groupsInRange) {
      const [items]: any = await db.query(
        "SELECT id, product_id, quantity, total_price FROM orders WHERE group_id = ? ORDER BY id ASC",
        [group.id],
      );
      let snapshot: any = null;
      try {
        snapshot =
          typeof group.payload_snapshot === "string"
            ? JSON.parse(group.payload_snapshot)
            : group.payload_snapshot;
      } catch {
        snapshot = null;
      }

      const signedItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
      const signedKey = normalizeItemKey(
        signedItems.map((item: any) => ({
          product_id: item.product_id,
          quantity: item.quantity,
        })),
      );
      const liveKey = normalizeItemKey(items);
      const signedTotal = Number(snapshot?.total || 0);
      const liveTotal = items.reduce(
        (sum: number, item: any) => sum + Number(item.total_price || 0),
        0,
      );
      const matches =
        Boolean(group.digital_signature) &&
        signedKey === liveKey &&
        Math.abs(signedTotal - liveTotal) < 0.01;

      results.push({
        groupId: group.id,
        groupCode: group.group_code,
        matches,
        signedItems: signedItems.length,
        liveItems: items.length,
        signedTotal,
        liveTotal: Number(liveTotal.toFixed(2)),
        hasSignature: Boolean(group.digital_signature),
      });
    }

    res.json({
      checked: results.length,
      mismatches: results.filter((result) => !result.matches),
      results,
    });
  } catch (error: any) {
    console.error("❌ reconcileOrders error:", error.message);
    res.status(500).json({
      message: "Error reconciling orders",
      details: error.message,
    });
  }
};

// PLACE MULTIPLE ORDERS (With Digital Signature + Snapshot)
export const placeOrder = async (req: Request, res: Response) => {
  const { items, allow_duplicate } = req.body;
  const user_id = (req as any).user.id;

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: "Cart is empty" });
  }

  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();

    if (!allow_duplicate) {
      const requestedKey = normalizeItemKey(items);
      const [recentGroups]: any = await conn.query(
        `SELECT id, group_code FROM order_groups
         WHERE user_id = ? AND status = 'Pending'
           AND created_at >= DATE_SUB(NOW(), INTERVAL 10 MINUTE)`,
        [user_id],
      );
      for (const group of recentGroups) {
        const [existingItems]: any = await conn.query(
          "SELECT product_id, quantity FROM orders WHERE group_id = ?",
          [group.id],
        );
        if (
          existingItems.length === items.length &&
          normalizeItemKey(existingItems) === requestedKey
        ) {
          await conn.rollback();
          return res.status(409).json({
            message: `An identical pending order (${group.group_code || `#GRP-${group.id}`}) was already placed in the last 10 minutes.`,
            duplicate: true,
            existingGroupId: group.id,
          });
        }
      }
    }

    // Group codes are random identifiers; never derive them from a sequence or timestamp.
    const groupCode = `LCC-ORDER-${randomUUID()}`;
    const [groupResult]: any = await conn.query(
      "INSERT INTO order_groups (user_id, group_code, status) VALUES (?, ?, ?)",
      [user_id, groupCode, "Pending"],
    );
    const groupId = groupResult.insertId;

    // 1. Fetch user info (needed for the snapshot)
    const [userRows]: any = await conn.query(
      "SELECT id, username, full_name, email, course FROM users WHERE id = ?",
      [user_id],
    );
    if (userRows.length === 0) throw new Error("User not found");
    const user = userRows[0];

    // 2. Insert order rows + collect items for snapshot
    const snapshotItems: Array<{
      product_id: number;
      name: string;
      size: string | null;
      course: string | null;
      quantity: number;
      unit_price: number;
    }> = [];

    for (const item of items) {
      const { product_id, quantity } = item;
      const [productRows]: any = await conn.query(
        "SELECT * FROM products WHERE id = ?",
        [product_id],
      );
      if (productRows.length === 0) throw new Error(`Product not found`);

      const product = productRows[0];
      if (product.stock_quantity < quantity)
        throw new Error(`Insufficient stock for ${product.name}`);

      const total_price = Number((product.price * quantity).toFixed(2));

      await conn.query(
        "INSERT INTO orders (group_id, user_id, product_id, quantity, total_price, status) VALUES (?, ?, ?, ?, ?, ?)",
        [groupId, user_id, product_id, quantity, total_price, "Pending"],
      );

      snapshotItems.push({
        product_id: product.id,
        name: product.name,
        size: product.size,
        course: product.course,
        quantity,
        unit_price: Number(product.price),
      });
    }

    // 3. Build snapshot + sign it
    const timestamp = new Date().toISOString();
    const snapshot = buildOrderSnapshot({
      group_id: groupId,
      group_code: groupCode,
      user: {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        email: user.email,
        course: user.course,
      },
      items: snapshotItems,
      timestamp,
    });

    const payloadString = buildCanonicalString(snapshot);
    const digitalSignature = signReceipt(payloadString);

    // 4. Save signature + snapshot
    await conn.query(
      "UPDATE order_groups SET digital_signature = ?, payload_snapshot = ? WHERE id = ?",
      [digitalSignature, payloadString, groupId],
    );

    await conn.commit();

    res.status(201).json({
      message: "Order placed",
      groupId,
      groupCode,
      digitalSignature,
      payloadSnapshot: payloadString,
      total: snapshot.total,
    });
  } catch (error: any) {
    await conn.rollback();
    console.error("❌ placeOrder error:", error.message);
    res.status(500).json({ message: error.message || "Error placing order" });
  } finally {
    conn.release();
  }
};

const INVALID_RECEIPT_MESSAGE = "Invalid or Tampered Receipt";

class InvalidReceiptError extends Error {
  status = 403;
  code = "INVALID_RECEIPT";

  constructor() {
    super(INVALID_RECEIPT_MESSAGE);
    this.name = "InvalidReceiptError";
  }
}

class ReceiptNotPendingError extends Error {
  status = 409;
  code = "ALREADY_CLAIMED";

  constructor(public currentStatus: string) {
    super(
      `Already claimed: this order is ${currentStatus} and cannot be scanned again.`,
    );
    this.name = "ReceiptNotPendingError";
  }
}

interface SignedReceipt {
  dataCanonical: string;
  sig: string;
  payload: any;
  groupId: number;
}

const canonicalizeReceiptData = (value: any): string => {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  return buildCanonicalString(parsed);
};

// Parse a raw signed QR string or an already-decoded {data,sig} object.
const parseSignedReceipt = (body: any): SignedReceipt => {
  const rawQr = body?.qr ?? body?.qr_code ?? body?.receipt ?? body?.raw_qr;
  let source = body;

  if (typeof rawQr === "string") source = JSON.parse(rawQr);
  else if (rawQr && typeof rawQr === "object") source = rawQr;

  const dataCanonical = canonicalizeReceiptData(source?.data);
  const sig = source?.sig ?? source?.signature;
  if (typeof sig !== "string" || sig.length === 0) throw new InvalidReceiptError();

  const payload = JSON.parse(dataCanonical);
  const groupId = Number(payload?.group_id ?? payload?.order_id);
  if (!Number.isInteger(groupId)) throw new InvalidReceiptError();

  return { dataCanonical, sig, payload, groupId };
};

const verifySignedReceiptAgainstGroup = (
  signedReceipt: SignedReceipt,
  group: any,
): void => {
  if (
    !group ||
    Number(group.id) !== signedReceipt.groupId ||
    !group.digital_signature ||
    !group.payload_snapshot
  ) {
    throw new InvalidReceiptError();
  }

  // Step 2: verify RSA-2048/SHA-256 over the canonical QR data.
  if (!verifyReceipt(signedReceipt.dataCanonical, signedReceipt.sig)) {
    throw new InvalidReceiptError();
  }

  // Step 4: require exact canonical snapshot equality with the QR data.
  const storedCanonical = canonicalizeReceiptData(group.payload_snapshot);
  if (
    !verifyReceipt(storedCanonical, String(group.digital_signature)) ||
    signedReceipt.dataCanonical !== storedCanonical ||
    (signedReceipt.payload?.group_code &&
      group.group_code &&
      signedReceipt.payload.group_code !== group.group_code)
  ) {
    throw new InvalidReceiptError();
  }
};

const assertOrderPending = (group: any): void => {
  const currentStatus = String(group?.status || "");
  // Reject every replay, including Processing; the explicit Completed/Refunded cases are part of this check.
  if (currentStatus !== "Pending") throw new ReceiptNotPendingError(currentStatus);
};

// Verify signed QR, exact snapshot equality, and replay state in one DB transaction.
export const verifyReceiptSignature = async (req: Request, res: Response) => {
  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();

    // Step 1: parse only the signed QR payload; never trust a separate group_id.
    const signedReceipt = parseSignedReceipt(req.body);
    const [groupRows]: any = await conn.query(
      `SELECT id, group_code, user_id, digital_signature, payload_snapshot, status
       FROM order_groups WHERE id = ? FOR UPDATE`,
      [signedReceipt.groupId],
    );
    if (groupRows.length === 0) throw new InvalidReceiptError();

    const group = groupRows[0];
    verifySignedReceiptAgainstGroup(signedReceipt, group);
    // Step 5: replay check while holding the order-row lock.
    assertOrderPending(group);

    await conn.commit();
    res.json({
      isValid: true,
      message: "Signature is valid. No tampering detected.",
      group_id: group.id,
      group_code: group.group_code,
      currentStatus: group.status,
      diffs: [],
    });
  } catch (error: any) {
    await conn.rollback();
    if (error instanceof InvalidReceiptError || error instanceof SyntaxError) {
      return res.status(403).json({
        isValid: false,
        message: INVALID_RECEIPT_MESSAGE,
      });
    }
    if (error instanceof ReceiptNotPendingError) {
      return res.status(error.status).json({
        isValid: false,
        message: error.message,
        code: error.code,
        currentStatus: error.currentStatus,
      });
    }
    console.error("verifyReceiptSignature error:", error?.message || "Unknown error");
    res.status(500).json({ isValid: false, message: INVALID_RECEIPT_MESSAGE });
  } finally {
    conn.release();
  }
};

// Scan Preview repeats signature, snapshot, and locked replay checks before showing any order data.
export const getScanPreview = async (req: Request, res: Response) => {
  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();
    const signedReceipt = parseSignedReceipt(req.body);
    const groupId = signedReceipt.groupId;
    const [groupRows]: any = await conn.query(
      `SELECT * FROM order_groups WHERE id = ? FOR UPDATE`,
      [groupId],
    );
    if (groupRows.length === 0) throw new InvalidReceiptError();

    const group = groupRows[0];
    verifySignedReceiptAgainstGroup(signedReceipt, group);
    assertOrderPending(group);

    const [dbItems]: any = await conn.query(
      `SELECT o.id, o.product_id, o.quantity, o.total_price, p.name, p.size, p.price
       FROM orders o JOIN products p ON o.product_id = p.id
       WHERE o.group_id = ?
       ORDER BY o.id ASC`,
      [groupId],
    );

    const orderByProduct = new Map<number, any>();
    for (const row of dbItems) orderByProduct.set(Number(row.product_id), row);

    const snapshot: OrderSnapshot = JSON.parse(signedReceipt.dataCanonical);
    const items = snapshot.items.map((i) => {
      const orderRow = orderByProduct.get(Number(i.product_id));
      if (!orderRow) throw new InvalidReceiptError();

      return {
        id: orderRow.id,
        product_id: Number(i.product_id),
        name: i.name,
        size: i.size,
        quantity: i.quantity,
        price: Number(i.unit_price),
        total_price: Number(i.subtotal),
      };
    });

    const [userRows]: any = await conn.query(
      "SELECT full_name, course FROM users WHERE id = ?",
      [group.user_id],
    );

    await conn.commit();
    res.json({
      group,
      user: userRows[0] || { full_name: "Unknown" },
      items,
    });
  } catch (error: any) {
    await conn.rollback();
    if (error instanceof InvalidReceiptError || error instanceof SyntaxError) {
      return res.status(403).json({ message: INVALID_RECEIPT_MESSAGE, code: "INVALID_RECEIPT" });
    }
    if (error instanceof ReceiptNotPendingError) {
      return res.status(error.status).json({
        message: error.message,
        code: error.code,
        currentStatus: error.currentStatus,
      });
    }
    console.error("getScanPreview error:", error?.message || "Unknown error");
    res.status(500).json({ message: "Error fetching preview" });
  } finally {
    conn.release();
  }
};

export const confirmScanOrder = async (req: Request, res: Response) => {
  const items = req.body.items;
  const conn = await db.getConnection();

  try {
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: "At least one item is required." });
    }

    await conn.beginTransaction();

    // Repeat all QR verification inside this transaction; never trust an earlier /verify call.
    const signedReceipt = parseSignedReceipt(req.body);
    const groupId = signedReceipt.groupId;
    const [groupRows]: any = await conn.query(
      `SELECT id, group_code, user_id, digital_signature, payload_snapshot, status
       FROM order_groups WHERE id = ? FOR UPDATE`,
      [groupId],
    );
    if (groupRows.length === 0) throw new InvalidReceiptError();

    const group = groupRows[0];
    verifySignedReceiptAgainstGroup(signedReceipt, group);
    // Step 5: row lock plus status check prevents screenshot and double-scan replay.
    assertOrderPending(group);
    if (
      req.body.expected_status &&
      req.body.expected_status !== group.status
    ) {
      const error: any = new Error(
        `This order changed to ${group.status} before confirmation. Refresh and scan again.`,
      );
      error.status = 409;
      error.code = "STATUS_CONFLICT";
      error.currentStatus = group.status;
      throw error;
    }

    const [orderRows]: any = await conn.query(
      `SELECT o.id, o.product_id, o.quantity, p.name, p.price
       FROM orders o
       JOIN products p ON o.product_id = p.id
       WHERE o.group_id = ?
       ORDER BY o.id ASC`,
      [groupId],
    );
    if (orderRows.length === 0)
      throw new Error("No order items found for this group.");

    const ordersById = new Map<number, any>();
    for (const row of orderRows) {
      ordersById.set(Number(row.id), row);
    }

    const processedIds = new Set<number>();

    let confirmedTotal = 0;

    for (const item of items) {
      const orderId = Number(item.id);
      const productId = Number(item.product_id);
      const quantity = Number(item.quantity);
      const orderRow = ordersById.get(orderId);

      if (!orderRow)
        throw new Error(`Item ${orderId} does not belong to this order group.`);
      if (Number(orderRow.product_id) !== productId)
        throw new Error(`Item ${orderId} has a product mismatch.`);
      if (!Number.isInteger(quantity) || quantity < 1)
        throw new Error("Invalid item quantity.");
      if (processedIds.has(orderId))
        throw new Error("Duplicate item in confirmation.");
      processedIds.add(orderId);

      const [productRows]: any = await conn.query(
        "SELECT stock_quantity, name FROM products WHERE id = ? FOR UPDATE",
        [productId],
      );
      if (productRows.length === 0) throw new Error("Product not found.");
      if (productRows[0].stock_quantity < quantity)
        throw new Error(`Not enough stock for ${productRows[0].name}.`);

      // Price comes from the locked database row; client totals are not authoritative.
      const totalPrice = Number((Number(orderRow.price) * quantity).toFixed(2));
      confirmedTotal += totalPrice;

      await conn.query(
        "UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ?",
        [quantity, productId],
      );
      await conn.query(
        "UPDATE orders SET quantity = ?, total_price = ?, status = 'Processing' WHERE id = ? AND group_id = ?",
        [quantity, totalPrice, orderId, groupId],
      );
    }

    const removedIds = [...ordersById.keys()].filter((id) => !processedIds.has(id));
    if (removedIds.length > 0) {
      await conn.query(
        `DELETE FROM orders WHERE group_id = ? AND id IN (${removedIds
          .map(() => "?")
          .join(",")})`,
        [groupId, ...removedIds],
      );
    }

    await conn.query(
      "UPDATE order_groups SET status = 'Processing', total_amount = ? WHERE id = ?",
      [confirmedTotal, groupId],
    );

    await conn.commit();
    res.json({
      message: "Order processed and stock updated successfully.",
      groupId,
      status: "Processing",
      updatedItems: processedIds.size,
    });
  } catch (error: any) {
    await conn.rollback();
    if (error instanceof InvalidReceiptError || error instanceof SyntaxError) {
      return res.status(403).json({ message: INVALID_RECEIPT_MESSAGE, code: "INVALID_RECEIPT" });
    }
    if (error instanceof ReceiptNotPendingError) {
      return res.status(error.status).json({
        message: error.message,
        code: error.code,
        currentStatus: error.currentStatus,
      });
    }
    console.error("confirmScanOrder error:", error?.message || "Unknown error");
    res.status(error.status || 500).json({
      message: error.message || "Server error during confirmation",
      code: error.code || "CONFIRM_FAILED",
      currentStatus: error.currentStatus,
    });
  } finally {
    conn.release();
  }
};

// Update whole Group Status (Admin dropdown)
export const updateOrderStatus = async (req: Request, res: Response) => {
  const { status, expected_status } = req.body;
  const { id } = req.params;
  const conn = await db.getConnection();

  try {
    if (status === "Refunded") {
      return res.status(400).json({
        message: "Use the refund action to mark an order as Refunded.",
      });
    }
    if (!(MANAGEABLE_STATUSES as readonly string[]).includes(status)) {
      return res.status(400).json({ message: "Invalid order status." });
    }

    await conn.beginTransaction();

    const [groupRows]: any = await conn.query(
      "SELECT status FROM order_groups WHERE id = ? FOR UPDATE",
      [id],
    );

    if (groupRows.length === 0) throw new Error("Order group not found.");

    const currentStatus = groupRows[0].status;
    if (currentStatus === "Refunded") {
      throw new Error("Refunded orders cannot be modified.");
    }

    if (expected_status && expected_status !== currentStatus) {
      const error: any = new Error(
        `Status changed from ${expected_status} to ${currentStatus} by another user. Refresh before editing.`,
      );
      error.status = 409;
      error.currentStatus = currentStatus;
      throw error;
    }

    if (status !== currentStatus) {
      const allowed = STATUS_TRANSITIONS[currentStatus] || [];
      if (!allowed.includes(status)) {
        const error: any = new Error(
          `Cannot change status from ${currentStatus} to ${status}.`,
        );
        error.status = 400;
        throw error;
      }
      if (status === "Cancelled" && STOCK_DEDUCTED_STATUSES.has(currentStatus)) {
        await restoreGroupStock(conn, id);
      }
    }

    await conn.query("UPDATE order_groups SET status = ? WHERE id = ?", [
      status,
      id,
    ]);
    await conn.query("UPDATE orders SET status = ? WHERE group_id = ?", [
      status,
      id,
    ]);

    await conn.commit();
    res.json({ message: "Status updated", status, currentStatus });
  } catch (error: any) {
    await conn.rollback();
    console.error("❌ updateOrderStatus error:", error.message);
    res.status(error.status || 500).json({
      message: error.message || "Error updating status",
      currentStatus: error.currentStatus,
    });
  } finally {
    conn.release();
  }
};

// Delete whole Group (Admin). Restores stock when a processed group is removed.
export const deleteOrder = async (req: Request, res: Response) => {
  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();

    const [groupRows]: any = await conn.query(
      "SELECT status FROM order_groups WHERE id = ? FOR UPDATE",
      [req.params.id],
    );

    if (groupRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ message: "Order group not found." });
    }

    const status = groupRows[0].status;
    if (status === "Refunded") {
      await conn.rollback();
      return res
        .status(400)
        .json({ message: "Refunded orders cannot be deleted." });
    }

    if (STOCK_DEDUCTED_STATUSES.has(status)) {
      await restoreGroupStock(conn, req.params.id);
    }

    await conn.query("DELETE FROM orders WHERE group_id = ?", [req.params.id]);
    await conn.query("DELETE FROM order_groups WHERE id = ?", [req.params.id]);
    await conn.commit();
    res.json({
      message: "Order group deleted",
      stockRestored: STOCK_DEDUCTED_STATUSES.has(status),
    });
  } catch (error: any) {
    await conn.rollback();
    console.error("❌ deleteOrder error:", error.message);
    res.status(500).json({ message: "Error deleting order" });
  } finally {
    conn.release();
  }
};

// Student Delete (Only if Pending)
export const deleteMyPendingOrder = async (req: Request, res: Response) => {
  const { id } = req.params;
  const userId = (req as any).user.id;

  try {
    const [groupRows]: any = await db.query(
      "SELECT * FROM order_groups WHERE id = ? AND user_id = ?",
      [id, userId],
    );
    if (groupRows.length === 0)
      return res.status(404).json({ message: "Order not found" });
    if (groupRows[0].status !== "Pending")
      return res
        .status(400)
        .json({ message: "Cannot delete processed orders." });

    await db.query("DELETE FROM order_groups WHERE id = ?", [id]);
    res.json({ message: "Pending order cancelled successfully" });
  } catch (error: any) {
    console.error("❌ deleteMyPendingOrder error:", error.message);
    res
      .status(500)
      .json({ message: "Error deleting order", details: error.message });
  }
};
