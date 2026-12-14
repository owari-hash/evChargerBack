import { Schema, model, type Document } from 'mongoose';

export type RefundRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface RefundRequestDoc extends Document {
  userId: string;
  userName?: string;
  phone?: string;
  amount: number;
  bankName: string;
  accountNumber: string;
  accountName: string;
  reason?: string;
  walletBalanceAtRequest: number;
  status: RefundRequestStatus;
  adminNote?: string;
  handledBy?: string;
  handledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const refundRequestSchema = new Schema<RefundRequestDoc>(
  {
    userId: { type: String, required: true, index: true },
    userName: { type: String, trim: true },
    phone: { type: String, trim: true, maxlength: 32 },
    amount: { type: Number, required: true, min: 1 },
    bankName: { type: String, required: true, trim: true, maxlength: 100 },
    accountNumber: { type: String, required: true, trim: true, maxlength: 64 },
    accountName: { type: String, required: true, trim: true, maxlength: 120 },
    reason: { type: String, trim: true, maxlength: 1000 },
    walletBalanceAtRequest: { type: Number, required: true, default: 0 },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },
    adminNote: { type: String, trim: true, maxlength: 500 },
    handledBy: { type: String, trim: true },
    handledAt: { type: Date },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = String(ret._id);
        delete ret.__v;
        return ret;
      },
    },
  },
);

refundRequestSchema.index({ status: 1, createdAt: -1 });
refundRequestSchema.index({ userId: 1, createdAt: -1 });

export const RefundRequest = model<RefundRequestDoc>('RefundRequest', refundRequestSchema);
