import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

const antigravityConfigSchema = new Schema(
  {
    _id: { type: String, default: 'default' },
    agyBinaryPath: { type: String, trim: true, default: 'agy' },
    figmaFileKey: { type: String, trim: true, default: '' },
    figmaMcpUrl: { type: String, trim: true, default: 'https://mcp.figma.com/mcp' },
    figmaToken: { type: String, select: false, default: '' },
    autoConnectMcp: { type: Boolean, default: true },
    requireApproval: { type: Boolean, default: true },
    mcpConnected: { type: Boolean, default: false },
    lastCheckedAt: { type: Date },
    lastStatusNote: { type: String, default: '' },
  },
  {
    timestamps: true,
    _id: false,
    toJSON: {
      transform(_doc, ret: Record<string, unknown>) {
        ret.id = ret._id;
        delete ret.__v;
        return ret;
      },
    },
  },
);

const antigravityMessageSchema = new Schema(
  {
    role: { type: String, enum: ['user', 'assistant', 'system'], required: true },
    content: { type: String, required: true },
    status: { type: String, enum: ['PENDING', 'AWAITING_APPROVAL', 'DONE', 'ERROR'], default: 'DONE' },
    deniedActions: { type: [String], default: [] },
    originalPrompt: { type: String },
    assetIds: { type: [String], default: [] },
    createdBy: { type: String },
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
antigravityMessageSchema.index({ createdAt: 1 });

const figmaLibraryAssetSchema = new Schema(
  {
    title: { type: String, trim: true, required: true },
    figmaFileKey: { type: String, trim: true },
    figmaNodeId: { type: String, trim: true },
    figmaUrl: { type: String, trim: true },
    filename: { type: String, required: true },
    imageUrl: { type: String, required: true },
    source: {
      type: String,
      enum: ['FIGMA_EXPORT', 'UPLOAD', 'AGY_GENERATED'],
      default: 'AGY_GENERATED',
    },
    createdBy: { type: String },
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
figmaLibraryAssetSchema.index({ createdAt: -1 });

export type AntigravityConfigDoc = HydratedDocument<InferSchemaType<typeof antigravityConfigSchema>>;
export type AntigravityMessageDoc = HydratedDocument<InferSchemaType<typeof antigravityMessageSchema>>;
export type FigmaLibraryAssetDoc = HydratedDocument<InferSchemaType<typeof figmaLibraryAssetSchema>>;

export const AntigravityConfig = model('AntigravityConfig', antigravityConfigSchema);
export const AntigravityMessage = model('AntigravityMessage', antigravityMessageSchema);
export const FigmaLibraryAsset = model('FigmaLibraryAsset', figmaLibraryAssetSchema);
