import { Schema, model, type InferSchemaType, type HydratedDocument } from 'mongoose';

const DEFAULT_SPLITS = [
  { id: 'owners', name: 'Эзэмшигч', percent: 20 },
  { id: 'support', name: 'Дэмжлэг', percent: 10 },
  { id: 'software', name: 'Программ', percent: 10 },
];

/**
 * Per-station persistent profit allocation & tariff configuration.
 */
const stationProfitConfigSchema = new Schema(
  {
    chargePointId: { type: String, required: true, unique: true, trim: true },
    useMeterCalc: { type: Boolean, default: false },
    meterCoeff: { type: Number, default: 40 },
    dayTariff: { type: Number, default: 278 },
    peakTariff: { type: Number, default: 417 },
    nightTariff: { type: Number, default: 168 },
    vatPercent: { type: Number, default: 10 },
    baseFeePct: { type: Number, default: 1 },
    extraCost: { type: Number, default: 0 },
    splits: { type: [Schema.Types.Mixed], default: () => DEFAULT_SPLITS.map((s) => ({ ...s })) },
    investment: { type: Number, default: 0 },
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

export type StationProfitConfigAttrs = InferSchemaType<typeof stationProfitConfigSchema>;
export type StationProfitConfigDoc = HydratedDocument<StationProfitConfigAttrs>;
export const StationProfitConfig = model('StationProfitConfig', stationProfitConfigSchema);

/**
 * Per-station, per-month electricity bill / 3-tier meter readings (өмнөх заалт / одоогийн заалт).
 */
const stationMonthlyElectricitySchema = new Schema(
  {
    chargePointId: { type: String, required: true, trim: true, index: true },
    yearMonth: { type: String, required: true, trim: true, index: true }, // YYYY-MM
    dayCost: { type: Number, default: 0 },
    eveningCost: { type: Number, default: 0 },
    nightCost: { type: Number, default: 0 },
    dayPrev: { type: Number, default: null },
    dayCurr: { type: Number, default: null },
    dayDiff: { type: Number, default: 0 },
    peakPrev: { type: Number, default: null },
    peakCurr: { type: Number, default: null },
    peakDiff: { type: Number, default: 0 },
    nightPrev: { type: Number, default: null },
    nightCurr: { type: Number, default: null },
    nightDiff: { type: Number, default: 0 },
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

stationMonthlyElectricitySchema.index({ chargePointId: 1, yearMonth: 1 }, { unique: true });

export type StationMonthlyElectricityAttrs = InferSchemaType<typeof stationMonthlyElectricitySchema>;
export type StationMonthlyElectricityDoc = HydratedDocument<StationMonthlyElectricityAttrs>;
export const StationMonthlyElectricity = model(
  'StationMonthlyElectricity',
  stationMonthlyElectricitySchema,
);
