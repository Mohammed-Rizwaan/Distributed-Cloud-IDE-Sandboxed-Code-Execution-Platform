import mongoose from 'mongoose';

const workspaceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, default: '', maxlength: 300 },
    ownerId: { type: String, default: 'default-user', index: true },
    templateSlug: { type: String, required: true, default: 'node-22' },
    status: {
      type: String,
      enum: ['idle', 'provisioning', 'running', 'stopped', 'error'],
      default: 'idle',
    },
    containerId: { type: String, default: null },
    containerMode: {
      type: String,
      enum: ['docker', 'local-sandbox'],
      default: 'local-sandbox',
    },
    lastAccessedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

export const Workspace =
  mongoose.models.Workspace || mongoose.model('Workspace', workspaceSchema);
