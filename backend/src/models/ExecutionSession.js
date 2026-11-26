import mongoose from 'mongoose';

const executionSessionSchema = new mongoose.Schema(
  {
    workspaceId: { type: String, required: true, index: true },
    containerId: { type: String, required: true },
    mode: {
      type: String,
      enum: ['docker', 'local-sandbox'],
      default: 'local-sandbox',
    },
    status: {
      type: String,
      enum: ['running', 'completed', 'failed', 'timeout', 'terminated'],
      default: 'running',
    },
    command: { type: String, default: '' },
    exitCode: { type: Number, default: null },
    stdout: { type: String, default: '' },
    stderr: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export const ExecutionSession =
  mongoose.models.ExecutionSession ||
  mongoose.model('ExecutionSession', executionSessionSchema);
