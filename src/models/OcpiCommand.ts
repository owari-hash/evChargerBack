import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const ocpiCommandSchema = new Schema(
  {
    connectionCode: { type: String, required: true, default: 'charger_mn', index: true },
    commandId: { type: String, required: true, unique: true },
    commandType: {
      type: String,
      enum: ['START_SESSION', 'STOP_SESSION'],
      required: true,
    },
    locationId: { type: String },
    evseUid: { type: String },
    connectorId: { type: String },
    sessionId: { type: String },
    authorizationReference: { type: String },
    tokenUid: { type: String },
    partnerMerchantId: { type: Schema.Types.ObjectId, ref: 'PartnerMerchant', index: true },
    clientRef: { type: String, trim: true },
    stopPrice: { type: Number },
    stopKw: { type: Number },
    responseUrl: { type: String, required: true },
    immediateResult: { type: String },
    asyncResult: { type: String },
    message: { type: String },
    timeoutSeconds: { type: Number },
    status: {
      type: String,
      enum: ['PENDING', 'ACCEPTED', 'REJECTED', 'TIMEOUT', 'FAILED', 'UNKNOWN_SESSION', 'NOT_SUPPORTED'],
      default: 'PENDING',
      index: true,
    },
    asyncReceivedAt: { type: Date },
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

export type OcpiCommandAttrs = InferSchemaType<typeof ocpiCommandSchema>;
export type OcpiCommandDoc = HydratedDocument<OcpiCommandAttrs>;
export const OcpiCommand = model('OcpiCommand', ocpiCommandSchema);
