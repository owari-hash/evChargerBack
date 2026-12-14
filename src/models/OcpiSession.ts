import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiSessionSchema = new Schema(
  {
    connectionCode: { type: String, required: true, default: 'charger_mn', index: true },
    countryCode: { type: String, required: true, default: 'MN' },
    partyId: { type: String, required: true, default: 'CHR' },
    sessionId: { type: String, required: true },
    /**
     * The id the driver API shows this session under, as `transactionId`.
     * Always negative so it never collides with a native OCPP transaction id.
     */
    driverTxId: { type: Number, index: true },
    startDateTime: { type: Date },
    endDateTime: { type: Date },
    kwh: { type: Number, default: 0 },
    maxAllowedCost: { type: Number },
    maxAllowedEnergyKwh: { type: Number },
    startSocPercent: { type: Number },
    socPercent: { type: Number },
    lastPowerW: { type: Number },
    telemetryHistory: {
      type: [
        {
          timestamp: { type: Date, required: true },
          powerW: { type: Number },
          socPercent: { type: Number },
          energyWh: { type: Number },
        },
      ],
      default: [],
    },
    cdrToken: { type: Schema.Types.Mixed },
    authMethod: { type: String },
    authorizationReference: { type: String, index: true },
    locationId: { type: String, index: true },
    evseUid: { type: String },
    connectorId: { type: String },
    currency: { type: String, default: 'MNT' },
    totalCost: {
      excl_vat: { type: Number },
      incl_vat: { type: Number },
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'COMPLETED', 'INVALID', 'PENDING', 'RESERVATION'],
      default: 'PENDING',
      index: true,
    },
    lastUpdated: { type: Date, index: true },
    /** Partner API fields when started via /api/partner/sessions/start */
    partnerMerchantId: { type: Schema.Types.ObjectId, ref: 'PartnerMerchant', index: true },
    clientRef: { type: String, trim: true },
    stopPrice: { type: Number },
    stopKw: { type: Number },
    stoppedRemotely: { type: Boolean, default: false },
    stopReason: { type: String },
    ebarimt: { type: Schema.Types.Mixed },
    priceAdjusted: {
      by: { type: String },
      real_kwh: { type: Number },
      real_amount: { type: Number },
    },
    priceBreakdown: {
      type: [
        {
          _id: false,
          from: { type: String },
          to: { type: String },
          period: { type: String },
          kw_price: { type: Number },
          kwh: { type: Number },
          amount: { type: Number },
        },
      ],
    },
    raw: { type: Schema.Types.Mixed },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = String(ret._id);
        delete ret.__v;
        return ret;
      },
    },
  },
);

ocpiSessionSchema.index({ connectionCode: 1, sessionId: 1 }, { unique: true });
ocpiSessionSchema.index({ partnerMerchantId: 1, clientRef: 1 }, { unique: true, sparse: true });

export type OcpiSessionAttrs = InferSchemaType<typeof ocpiSessionSchema>;
export type OcpiSessionDoc = HydratedDocument<OcpiSessionAttrs>;
export const OcpiSession = model('OcpiSession', ocpiSessionSchema);
