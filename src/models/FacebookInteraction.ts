import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const facebookInteractionSchema = new Schema(
  {
    channel: {
      type: String,
      enum: ['COMMENT', 'MESSENGER'],
      required: true,
      index: true,
    },
    externalId: { type: String, required: true, unique: true },
    senderId: { type: String },
    senderName: { type: String },
    fbPostId: { type: String },
    incomingText: { type: String, required: true },
    replyText: { type: String },
    status: {
      type: String,
      enum: ['REPLIED', 'FAILED'],
      default: 'REPLIED',
    },
    error: { type: String },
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

facebookInteractionSchema.index({ createdAt: -1 });

export type FacebookInteractionAttrs = InferSchemaType<typeof facebookInteractionSchema>;
export type FacebookInteractionDoc = HydratedDocument<FacebookInteractionAttrs>;
export const FacebookInteraction = model('FacebookInteraction', facebookInteractionSchema);
