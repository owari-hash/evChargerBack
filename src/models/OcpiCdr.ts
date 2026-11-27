import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiCdrSchema = new Schema(
  {
    connectionCode: { type: String, required: true, default: 'charger_mn', index: true },
    countryCode: { type: String, required: true, default: 'MN' },
    partyId: { type: String, required: true, default: 'CHR' },
    cdrId: { type: String, required: true },
    sessionId: { type: String, index: true },
    startDateTime: { type: Date, index: true },
    endDateTime: { type: Date },
    cdrToken: { type: Schema.Types.Mixed },
    authMethod: { type: String },
    authorizationReference: { type: String, index: true },
    cdrLocation: { type: Schema.Types.Mixed },
    currency: { type: String, default: 'MNT' },
    tariffs: { type: [Schema.Types.Mixed], default: [] },
    chargingPeriods: { type: [Schema.Types.Mixed], default: [] },
    totalCost: {
      excl_vat: { type: Number },
      incl_vat: { type: Number },
    },
    totalEnergy: { type: Number, default: 0 },
    totalTime: { type: Number, default: 0 },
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

ocpiCdrSchema.index({ connectionCode: 1, cdrId: 1 }, { unique: true });

export type OcpiCdrAttrs = InferSchemaType<typeof ocpiCdrSchema>;
export type OcpiCdrDoc = HydratedDocument<OcpiCdrAttrs>;
export const OcpiCdr = model('OcpiCdr', ocpiCdrSchema);
