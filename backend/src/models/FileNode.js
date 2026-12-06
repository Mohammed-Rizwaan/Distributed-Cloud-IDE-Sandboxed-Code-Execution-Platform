import mongoose from 'mongoose';

const fileNodeSchema = new mongoose.Schema(
  {
    workspaceId: { type: String, required: true, index: true },
    path: { type: String, required: true },
    name: { type: String, required: true },
    parentPath: { type: String, required: true, default: '/' },
    type: { type: String, enum: ['file', 'directory'], required: true },
    language: { type: String, default: 'plaintext' },
    content: { type: String, default: '' },
    yjsState: { type: Buffer, default: null },
    sizeBytes: { type: Number, default: 0 },
  },
  { timestamps: true }
);

fileNodeSchema.index({ workspaceId: 1, path: 1 }, { unique: true });

export const FileNode =
  mongoose.models.FileNode || mongoose.model('FileNode', fileNodeSchema);
