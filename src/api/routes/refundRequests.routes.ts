import { Router } from 'express';
import { z } from 'zod';
import { RefundRequest } from '../../models/RefundRequest';
import { credit, debit } from '../../services/wallet.service';
import { store } from '../../driver/store';
import { sendSms, templates } from '../../driver/notify';
import { asyncHandler, requireAuth, requireOperator, validate } from '../middleware';
import { notFound } from '../../lib/errors';

export const refundRequestsRouter = Router();

refundRequestsRouter.use(requireAuth);

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  status: z.enum(['all', 'PENDING', 'APPROVED', 'REJECTED']).optional().default('all'),
  search: z.string().trim().optional(),
});

/**
 * GET /api/refund-requests
 * Lists driver refund requests for all authenticated admin/client users.
 */
refundRequestsRouter.get(
  '/',
  validate(listQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof listQuerySchema>;
    const filter: Record<string, unknown> = {};

    if (q.status !== 'all') {
      filter.status = q.status;
    }

    if (q.search) {
      const regex = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { userName: regex },
        { phone: regex },
        { bankName: regex },
        { accountNumber: regex },
        { accountName: regex },
        { reason: regex },
      ];
    }

    const [rows, total, pendingCount, approvedAgg] = await Promise.all([
      RefundRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit)
        .lean(),
      RefundRequest.countDocuments(filter),
      RefundRequest.countDocuments({ status: 'PENDING' }),
      RefundRequest.aggregate<{ _id: null; count: number; amount: number }>([
        { $match: { status: 'APPROVED' } },
        { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: '$amount' } } },
      ]),
    ]);

    const formatted = rows.map((r) => ({
      id: String(r._id),
      userId: r.userId,
      userName: r.userName ?? null,
      phone: r.phone ?? null,
      amount: r.amount,
      bankName: r.bankName,
      accountNumber: r.accountNumber,
      accountName: r.accountName,
      reason: r.reason ?? null,
      walletBalanceAtRequest: r.walletBalanceAtRequest ?? 0,
      status: r.status,
      adminNote: r.adminNote ?? null,
      handledBy: r.handledBy ?? null,
      handledAt: r.handledAt ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));

    res.json({
      data: formatted,
      total,
      page: q.page,
      limit: q.limit,
      totalPages: Math.ceil(total / q.limit),
      summary: {
        pendingCount,
        approvedCount: approvedAgg[0]?.count ?? 0,
        approvedAmount: approvedAgg[0]?.amount ?? 0,
      },
    });
  }),
);

const patchSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  adminNote: z.string().trim().max(500).optional(),
});

/**
 * PATCH /api/refund-requests/:id
 * Approve or reject a refund request (operators and admins only).
 */
refundRequestsRouter.patch(
  '/:id',
  requireOperator,
  validate(patchSchema, 'body'),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof patchSchema>;
    const existing = await RefundRequest.findById(req.params.id).lean();
    if (!existing) throw notFound('Буцаалтын хүсэлт олдсонгүй');

    if (body.status === 'APPROVED' && existing.status !== 'APPROVED') {
      const movement = await debit(
        { ownerType: 'USER', ownerId: existing.userId },
        existing.amount,
        'ADJUSTMENT',
        {
          idempotencyKey: `refund-request-approve:${String(existing._id)}`,
          description: `Хэтэвчний үлдэгдэл буцаалт (${existing.bankName} · ${existing.accountNumber})`,
        },
        { allowNegative: false },
      );

      if (!movement.duplicate) {
        void (async () => {
          try {
            const phone =
              existing.phone ||
              (await store.findUserById(existing.userId).catch(() => null))?.phone;
            if (phone) {
              const fee = Math.floor(1000 + existing.amount * 0.02);
              const netAmount = Math.max(0, existing.amount - fee);
              await sendSms({
                to: phone,
                text: templates.refundSms(
                  netAmount.toLocaleString('mn-MN'),
                  existing.accountNumber,
                  movement.balance.toLocaleString('mn-MN'),
                  fee.toLocaleString('mn-MN'),
                ),
              });
            }
          } catch {
            // SMS failure should not fail the refund approval response
          }
        })();
      }
    } else if (existing.status === 'APPROVED' && body.status === 'REJECTED') {
      await credit(
        { ownerType: 'USER', ownerId: existing.userId },
        existing.amount,
        'ADJUSTMENT',
        {
          idempotencyKey: `refund-request-revert:${String(existing._id)}`,
          description: `Буцаалтын хүсэлт цуцлагдсан тул үлдэгдэл буцаан олгов`,
        },
      );
    }

    const updated = await RefundRequest.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          status: body.status,
          ...(body.adminNote !== undefined ? { adminNote: body.adminNote } : {}),
          handledBy: req.user?.email ?? req.user?.id,
          handledAt: new Date(),
        },
      },
      { new: true },
    ).lean();

    if (!updated) throw notFound('Буцаалтын хүсэлт олдсонгүй');

    res.json({
      id: String(updated._id),
      status: updated.status,
      adminNote: updated.adminNote ?? null,
      handledBy: updated.handledBy ?? null,
      handledAt: updated.handledAt ?? null,
    });
  }),
);
