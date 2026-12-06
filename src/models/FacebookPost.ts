import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const facebookPostSchema = new Schema(
  {
    topic: { type: String, trim: true, required: true },
    prompt: { type: String, trim: true },
    caption: { type: String, required: true },
    imagePrompt: { type: String },
    imageUrl: { type: String },
    imageFilename: { type: String },
    status: {
      type: String,
      enum: ['GENERATING', 'DRAFT', 'SCHEDULED', 'PUBLISHED', 'FAILED'],
      default: 'DRAFT',
      index: true,
    },
    source: {
      type: String,
      enum: ['ADMIN_GEMINI', 'ADMIN_MANUAL', 'N8N'],
      default: 'ADMIN_GEMINI',
    },
    fbPostId: { type: String },
    fbPermalink: { type: String },
    fbIsPublished: { type: Boolean },
    fbIsHidden: { type: Boolean },
    fbVerifiedAt: { type: Date },
    error: { type: String },
    publishedAt: { type: Date },
    createdBy: { type: String },
    metrics: {
      likes: { type: Number, default: 0 },
      comments: { type: Number, default: 0 },
      shares: { type: Number, default: 0 },
      syncedAt: { type: Date },
    },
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

facebookPostSchema.index({ createdAt: -1 });

export type FacebookPostAttrs = InferSchemaType<typeof facebookPostSchema>;
export type FacebookPostDoc = HydratedDocument<FacebookPostAttrs>;
export const FacebookPost = model('FacebookPost', facebookPostSchema);
