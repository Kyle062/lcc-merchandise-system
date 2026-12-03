import express from "express";
import {
  getAllOrders,
  getOrderById,
  getMyOrders,
  placeOrder,
  updateOrderStatus,
  deleteOrder,
  deleteMyPendingOrder,
  getScanPreview,
  confirmScanOrder,
  verifyReceiptSignature,
  verifyStoredReceipt,
  compareReceiptForTailor,
  reconcileOrders,
} from "../controllers/orderController";
import { protect, authorize } from "../middleware/authMiddleware";

const router = express.Router();

// Admin & Staff routes
router.get("/", protect, authorize(["admin", "staff"]), getAllOrders);
router.get("/my-orders", protect, authorize(["student"]), getMyOrders);
router.get(
  "/reconcile",
  protect,
  authorize(["admin", "staff"]),
  reconcileOrders,
);
router.get("/:id", protect, authorize(["admin", "staff"]), getOrderById);

// Student routes
router.post("/", protect, authorize(["student"]), placeOrder);

// Scanner routes
router.post(
  "/scan-preview",
  protect,
  authorize(["admin", "staff"]),
  getScanPreview,
);
router.post(
  "/confirm-scan",
  protect,
  authorize(["admin", "staff"]),
  confirmScanOrder,
);

// Verify signed QR, exact payload snapshot, and replay state.
router.post("/verify", protect, authorize(["admin", "staff"]), verifyReceiptSignature);
router.post(
  "/verify-stored",
  protect,
  authorize(["admin", "staff"]),
  verifyStoredReceipt,
);
// Tailor scan compares the order QR with the exact QR kept in the admin record.
router.post(
  "/verify-tailor",
  protect,
  authorize(["tailor", "admin", "staff"]),
  compareReceiptForTailor,
);

// Backward-compatible alias for existing clients.
router.post(
  "/verify-receipt",
  protect,
  authorize(["admin", "staff"]),
  verifyReceiptSignature,
);

// Update status (Now updates the whole group)
router.put(
  "/:id/status",
  protect,
  authorize(["admin", "staff"]),
  updateOrderStatus,
);

// Delete routes
router.delete(
  "/my-orders/:id",
  protect,
  authorize(["student"]),
  deleteMyPendingOrder,
);
router.delete("/:id", protect, authorize(["admin"]), deleteOrder);

export default router;
