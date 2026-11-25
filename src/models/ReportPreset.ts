import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

/**
 * Saved bank accounts ("Дансны сан") used in station revenue allocation reports.
 */
const reportBankAccountSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    bank: { type: String, default: '', trim: true },
    account: { type: String, required: true, trim: true },
    updatedBy: { type: String },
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

export type ReportBankAccountAttrs = InferSchemaType<typeof reportBankAccountSchema>;
export type ReportBankAccountDoc = HydratedDocument<ReportBankAccountAttrs>;
export const ReportBankAccount = model('ReportBankAccount', reportBankAccountSchema);

export async function ensureDefaultReportBankAccounts(): Promise<void> {
  const count = await ReportBankAccount.countDocuments();
  if (count > 0) return;
  await ReportBankAccount.insertMany([
    {
      name: 'ЖИРКТО ХХК /IT платформ/',
      bank: 'Голомт',
      account: '88001500 2255103877',
    },
    {
      name: 'СЕКУОИА ИНДАСТРИАЛ ХХК /Засвар үйлчилгээ/',
      bank: 'Хаан',
      account: '5111748965',
    },
  ]);
}

/**
 * Saved station groups & per-station/per-group report configurations (meters,
 * last readings, owners, recipients, direct costs, and last period end).
 */
const reportPresetSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    name: { type: String, default: '', trim: true },
    isGroup: { type: Boolean, default: false, index: true },
    stationIds: { type: [String], default: [] },
    stationOwner: { type: String, default: '', trim: true },
    siteOwner: { type: String, default: '', trim: true },
    meters: { type: [Schema.Types.Mixed], default: [] },
    simCost: { type: String, default: '5000' },
    extraCosts: { type: [Schema.Types.Mixed], default: [] },
    recipients: { type: [Schema.Types.Mixed], default: [] },
    lastPeriodEnd: { type: String },
    end: { type: String, default: '' },
    updatedBy: { type: String },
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

export type ReportPresetAttrs = InferSchemaType<typeof reportPresetSchema>;
export type ReportPresetDoc = HydratedDocument<ReportPresetAttrs>;
export const ReportPreset = model('ReportPreset', reportPresetSchema);
