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
    socPercent: { type: Number },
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

export type OcpiSessionAttrs = InferSchemaType<typeof ocpiSessionSchema>;
export type OcpiSessionDoc = HydratedDocument<OcpiSessionAttrs>;
export const OcpiSession = model('OcpiSession', ocpiSessionSchema);
