import dns from 'node:dns';
import mongoose from 'mongoose';
import { env } from './env.js';

/**
 * Connects to MongoDB. Fails fast with a clear error if unreachable.
 * No in-memory fallback.
 *
 * @returns {Promise<{ mode: 'mongodb', dbName: string }>}
 */
export async function connectDatabase() {
  if (!env.mongodbUri) {
    throw new Error('MONGODB_URI is required.');
  }

  // Windows SRV DNS lookup safeguard for MongoDB Atlas
  if (env.mongodbUri.startsWith('mongodb+srv://')) {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  }

  try {
    await mongoose.connect(env.mongodbUri, {
      serverSelectionTimeoutMS: 5000,
    });
    return {
      mode: 'mongodb',
      dbName: mongoose.connection.name || 'unknown',
    };
  } catch (err) {
    throw new Error(`Failed to connect to MongoDB: ${err.message}`);
  }
}

/**
 * Actively pings MongoDB to confirm live connectivity.
 *
 * @returns {Promise<boolean>}
 */
export async function pingDatabase() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return false;
  }
  try {
    await mongoose.connection.db.admin().command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Gracefully closes the MongoDB connection if active.
 *
 * @returns {Promise<void>}
 */
export async function disconnectDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}
