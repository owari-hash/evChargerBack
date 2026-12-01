import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const parkSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, trim: true, index: true },
    name: { type: String, required: true, trim: true },
    address: { type: String, trim: true, default: '' },
    latitude: { type: Number },
    longitude: { type: Number },
    image: { type: String, trim: true },
    contactPhone: { type: String, trim: true },
    openHours: { type: String, trim: true, default: '24/7' },
    isActive: { type: Boolean, default: true, index: true },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = ret.code || String(ret._id);
        delete ret.__v;
        return ret;
      },
    },
  },
);

export type ParkAttrs = InferSchemaType<typeof parkSchema>;
export type ParkDoc = HydratedDocument<ParkAttrs>;
export const Park = model('Park', parkSchema);
