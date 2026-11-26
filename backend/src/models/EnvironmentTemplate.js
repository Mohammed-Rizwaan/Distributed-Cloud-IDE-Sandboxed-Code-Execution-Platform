import mongoose from 'mongoose';

const starterFileSchema = new mongoose.Schema(
  {
    path: { type: String, required: true },
    content: { type: String, default: '' },
    language: { type: String, default: 'plaintext' },
  },
  { _id: false }
);

const environmentTemplateSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    runtime: {
      type: String,
      enum: ['node', 'python', 'cpp', 'bash'],
      required: true,
    },
    dockerImage: { type: String, required: true },
    defaultCommand: { type: String, default: 'sh' },
    resourceLimits: {
      memoryMb: { type: Number, default: 256 },
      cpuQuota: { type: Number, default: 50000 },
      pidsLimit: { type: Number, default: 64 },
      networkDisabled: { type: Boolean, default: true },
    },
    starterFiles: { type: [starterFileSchema], default: [] },
  },
  { timestamps: true }
);

export const EnvironmentTemplate =
  mongoose.models.EnvironmentTemplate ||
  mongoose.model('EnvironmentTemplate', environmentTemplateSchema);
