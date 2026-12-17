import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiConnectionSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, default: 'charger_mn' },
    name: { type: String, required: true, default: 'charger.mn' },
    /**
     * EMSP = Eplug acts as eMSP consuming an external CPO (e.g. charger.mn).
     * CPO  = Eplug acts as CPO exposing its own stations to an external eMSP partner.
     */
    role: { type: String, enum: ['EMSP', 'CPO'], default: 'EMSP', index: true },
    cpoCountryCode: { type: String, required: true, default: 'MN' },
    cpoPartyId: { type: String, required: true, default: 'CHR' },
    emspCountryCode: { type: String, required: true, default: 'MN' },
    emspPartyId: { type: String, required: true, default: 'EPL' },
    versionsUrl: { type: String, required: true, default: 'https://ev.charger.mn/ocpi/versions' },
    /** Optional station whitelist for CPO-role partners (empty = all public ChargePoints). */
    allowedChargePointIds: { type: [Schema.Types.ObjectId], ref: 'ChargePoint', default: [] },
    /** One-time registration token (Token A), cleared once handshake completes. */
    tokenA: { type: String, select: false },
    /** Token CPO uses to call our eMSP endpoints. */
    tokenB: { type: String, select: false },
    /** Token we use to call CPO endpoints. */
    tokenC: { type: String, select: false },
    /** Resolved OCPI 2.2.1 CPO endpoint URLs keyed by identifier. */
    endpoints: {
      type: Map,
      of: String,
      default: {},
    },
    status: {
      type: String,
      enum: ['DISCONNECTED', 'PENDING', 'CONNECTED'],
      default: 'DISCONNECTED',
      index: true,
    },
    lastHandshakeAt: { type: Date },
    lastLocationSyncAt: { type: Date },
    lastTariffSyncAt: { type: Date },
    lastSessionSyncAt: { type: Date },
    lastCdrSyncAt: { type: Date },
    lastError: { type: String },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = String(ret._id);
        delete ret.tokenA;
        delete ret.tokenB;
        delete ret.tokenC;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export type OcpiConnectionAttrs = InferSchemaType<typeof ocpiConnectionSchema>;
export type OcpiConnectionDoc = HydratedDocument<OcpiConnectionAttrs>;
export const OcpiConnection = model('OcpiConnection', ocpiConnectionSchema);
