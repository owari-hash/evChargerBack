import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiLocationSchema = new Schema(
  {
    connectionCode: { type: String, required: true, default: 'charger_mn', index: true },
    countryCode: { type: String, required: true, default: 'MN' },
    partyId: { type: String, required: true, default: 'CHR' },
    locationId: { type: String, required: true },
    publish: { type: Boolean, default: true },
    name: { type: String },
    /** Operator-overridden display name in our system; preserved across OCPI syncs. */
    customName: { type: String, trim: true },
    /** Legacy Eplug ChargePoint.cpId whose QR stickers should redirect to this OCPI location. */
    mappedCpId: { type: String, trim: true, index: true },
    /** Operator-overridden labels per EVSE uid; preserved across OCPI syncs. */
    evseLabels: { type: Map, of: String, default: undefined },
    address: { type: String },
    city: { type: String },
    country: { type: String },
    coordinates: {
      latitude: { type: String },
      longitude: { type: String },
    },
    timeZone: { type: String, default: 'Asia/Ulaanbaatar' },
    evses: { type: [Schema.Types.Mixed], default: [] },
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

ocpiLocationSchema.index({ connectionCode: 1, locationId: 1 }, { unique: true });

export type OcpiLocationAttrs = InferSchemaType<typeof ocpiLocationSchema>;
export type OcpiLocationDoc = HydratedDocument<OcpiLocationAttrs>;
export const OcpiLocation = model('OcpiLocation', ocpiLocationSchema);
