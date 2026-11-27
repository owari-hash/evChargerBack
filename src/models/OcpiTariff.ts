import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiTariffSchema = new Schema(
  {
    connectionCode: { type: String, required: true, default: 'charger_mn', index: true },
    countryCode: { type: String, required: true, default: 'MN' },
    partyId: { type: String, required: true, default: 'CHR' },
    tariffId: { type: String, required: true },
    currency: { type: String, default: 'MNT' },
    type: { type: String, default: 'REGULAR' },
    elements: { type: [Schema.Types.Mixed], default: [] },
    lastUpdated: { type: Date },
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

ocpiTariffSchema.index({ connectionCode: 1, tariffId: 1 }, { unique: true });

export type OcpiTariffAttrs = InferSchemaType<typeof ocpiTariffSchema>;
export type OcpiTariffDoc = HydratedDocument<OcpiTariffAttrs>;
export const OcpiTariff = model('OcpiTariff', ocpiTariffSchema);
