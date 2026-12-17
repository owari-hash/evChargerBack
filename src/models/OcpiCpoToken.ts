import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiCpoTokenSchema = new Schema(
  {
    connectionCode: { type: String, required: true, index: true },
    countryCode: { type: String, required: true },
    partyId: { type: String, required: true },
    uid: { type: String, required: true },
    type: { type: String, enum: ['RFID', 'APP_USER', 'AD_HOC_USER', 'OTHER'], default: 'RFID' },
    contractId: { type: String, required: true },
    visualNumber: { type: String },
    issuer: { type: String, required: true },
    groupId: { type: String },
    valid: { type: Boolean, default: true },
    whitelist: {
      type: String,
      enum: ['ALWAYS', 'ALLOWED', 'ALLOWED_OFFLINE', 'NEVER'],
      default: 'ALLOWED',
    },
    language: { type: String },
    lastUpdated: { type: Date, default: Date.now },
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

ocpiCpoTokenSchema.index({ connectionCode: 1, countryCode: 1, partyId: 1, uid: 1, type: 1 }, { unique: true });

export type OcpiCpoTokenAttrs = InferSchemaType<typeof ocpiCpoTokenSchema>;
export type OcpiCpoTokenDoc = HydratedDocument<OcpiCpoTokenAttrs>;
export const OcpiCpoToken = model('OcpiCpoToken', ocpiCpoTokenSchema);
