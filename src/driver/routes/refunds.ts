import { Router } from 'express';
import { z } from 'zod';
import { RefundRequest } from '../../models/RefundRequest';
import { findWallet } from '../../services/wallet.service';
import { requireUser } from '../auth/session';
import { badRequest, guard, HOUR, parseBody, route } from '../http';

export const refundRequestRoutes = Router();

const createSchema = z.object({
  amount: z.coerce.number().int().min(1000, 'Буцаах дүн хамгийн багадаа 1,000₮ байна'),
  bankName: z.string().trim().min(2, 'Банкны нэр оруулна уу').max(100),
  accountNumber: z.string().trim().min(4, 'Дансны дугаар оруулна уу').max(64),
  accountName: z.string().trim().min(2, 'Данс эзэмшигчийн нэр оруулна уу').max(120),
  reason: z.string().trim().max(1000).optional(),
});

/**
 * GET /app-api/refund-requests
 * Returns the signed-in driver's refund requests, newest first.
 */
refundRequestRoutes.get(
  '/',
  route(async (req) => {
    const user = await requireUser(req, { allowUnacceptedTerms: true });
    const rows = await RefundRequest.find({ userId: user.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return {
      requests: rows.map((r) => ({
        id: String(r._id),
        amount: r.amount,
        bankName: r.bankName,
        accountNumber: r.accountNumber,
        accountName: r.accountName,
        reason: r.reason ?? '',
        status: r.status,
        adminNote: r.adminNote ?? '',
        createdAt: r.createdAt,
        handledAt: r.handledAt ?? null,
      })),
    };
  }),
);

/**
 * POST /app-api/refund-requests
 * Submit a wallet refund request from the kiosk / app.
 */
refundRequestRoutes.post(
  '/',
  route(async (req) => {
    guard(req, 'refund-request', 10, HOUR);
    const user = await requireUser(req, { allowUnacceptedTerms: true });
    const body = parseBody(req, createSchema);

    const wallet = await findWallet({ ownerType: 'USER', ownerId: user.id });
    const balance = wallet?.balance ?? 0;
    if (balance <= 0 || body.amount > balance) {
      throw badRequest('Хэтэвчний үлдэгдэл хүрэлцэхгүй байна');
    }

    const pendingAgg = await RefundRequest.aggregate<{ _id: null; total: number }>([
      { $match: { userId: user.id, status: 'PENDING' } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]);
    const pendingTotal = pendingAgg[0]?.total ?? 0;
    if (pendingTotal + body.amount > balance) {
      throw badRequest(
        `Хүлээгдэж буй буцаалтын хүсэлт (${pendingTotal.toLocaleString('en-US')}₮) болон шинэ дүнгийн нийлбэр хэтэвчний үлдэгдлээс хэтэрч байна`,
      );
    }

    const doc = await RefundRequest.create({
      userId: user.id,
      userName: user.name?.trim() || undefined,
      phone: user.phone?.trim() || undefined,
      amount: body.amount,
      bankName: body.bankName,
      accountNumber: body.accountNumber,
      accountName: body.accountName,
      reason: body.reason || undefined,
      walletBalanceAtRequest: balance,
      status: 'PENDING',
    });

    return {
      ok: true,
      request: {
        id: String(doc._id),
        amount: doc.amount,
        bankName: doc.bankName,
        accountNumber: doc.accountNumber,
        accountName: doc.accountName,
        reason: doc.reason ?? '',
        status: doc.status,
        adminNote: doc.adminNote ?? '',
        createdAt: doc.createdAt,
        handledAt: doc.handledAt ?? null,
      },
    };
  }),
);
