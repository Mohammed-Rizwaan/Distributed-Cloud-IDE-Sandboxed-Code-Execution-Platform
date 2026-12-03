import dns from 'node:dns';
import mongoose from 'mongoose';
import { env } from './env.js';

let isUsingMemoryStore = false;

/**
 * Connects to MongoDB if MONGODB_URI is configured, otherwise falls back
 * to an in-memory store so the platform runs cleanly without external DB setup.
 *
 * @returns {Promise<{ mode: 'mongodb' | 'memory', uri?: string }>}
 */
export async function connectDatabase() {
  if (!env.mongodbUri) {
    isUsingMemoryStore = true;
    return { mode: 'memory' };
  }

  try {
    // Windows SRV DNS lookup safeguard for MongoDB Atlas
    if (env.mongodbUri.startsWith('mongodb+srv://')) {
      dns.setServers(['8.8.8.8', '1.1.1.1']);
    }

    await mongoose.connect(env.mongodbUri, {
      serverSelectionTimeoutMS: 3000,
    });
    isUsingMemoryStore = false;
    return { mode: 'mongodb', uri: env.mongodbUri };
  } catch (err) {
    console.warn(`[db] MongoDB unavailable (${err.message}); falling back to in-memory store.`);
    isUsingMemoryStore = true;
    return { mode: 'memory' };
  }
}

/**
 * Returns whether the backend is currently operating in in-memory fallback mode.
 *
 * @returns {boolean}
 */
export function isMemoryMode() {
  return isUsingMemoryStore || mongoose.connection.readyState !== 1;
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
