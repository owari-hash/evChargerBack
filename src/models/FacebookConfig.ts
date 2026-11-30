import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const facebookConfigSchema = new Schema(
  {
    _id: { type: String, default: 'default' },
    pageId: { type: String, trim: true, default: '' },
    pageName: { type: String, trim: true, default: 'Eplug.mn' },
    pageAccessToken: { type: String, select: false, default: '' },
    geminiApiKey: { type: String, select: false, default: '' },
    cloudflareAccountId: { type: String, trim: true, default: '' },
    cloudflareApiToken: { type: String, select: false, default: '' },
    n8nWebhookUrl: { type: String, trim: true, default: '' },
    n8nSecret: { type: String, trim: true, default: '' },
    metaVerifyToken: { type: String, trim: true, default: '' },
    autoPostEnabled: { type: Boolean, default: false },
    autoReplyComments: { type: Boolean, default: false },
    autoReplyMessenger: { type: Boolean, default: false },
    autoPostOnNewStation: { type: Boolean, default: false },
    scheduleMode: {
      type: String,
      enum: ['OFF', 'DAILY', 'WEEKLY'],
      default: 'OFF',
    },
    scheduleHour: { type: Number, default: 10, min: 0, max: 23 },
    defaultTone: { type: String, default: 'friendly' },
    brandContext: {
      type: String,
      default:
        'Eplug нь Монгол Улс дахь цахилгаан автомашины хурдан цэнэглэх сүлжээ (120kW+ DC хурдан цэнэглэгч, QPay/Toki/картаар төлбөр, шөнийн хямдралтай тариф).',
    },
    lastPublishedAt: { type: Date },
  },
  {
    timestamps: true,
    _id: false,
    toJSON: {
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = ret._id;
        delete ret.pageAccessToken;
        delete ret.geminiApiKey;
        delete ret.cloudflareApiToken;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export type FacebookConfigAttrs = InferSchemaType<typeof facebookConfigSchema>;
export type FacebookConfigDoc = HydratedDocument<FacebookConfigAttrs>;
export const FacebookConfig = model('FacebookConfig', facebookConfigSchema);
