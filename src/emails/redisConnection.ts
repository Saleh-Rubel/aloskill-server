import { Redis, type RedisOptions } from 'ioredis';

import { config } from '../config/env.js';

type RedisRole = 'producer' | 'worker';

const useTls = process.env.REDIS_TLS === 'true';

function connectionOptions(role: RedisRole): RedisOptions {
  return {
    host: config.REDIS_HOST,
    port: Number(config.REDIS_PORT),
    password: config.REDIS_PASSWORD,
    tls: useTls ? {} : undefined,
    enableReadyCheck: true,
    maxRetriesPerRequest: role === 'worker' ? null : 1,
    connectTimeout: 10_000,
    retryStrategy(times) {
      return Math.min(times * 100, 3_000);
    },
  };
}

export function createRedisConnection(role: RedisRole): Redis {
  const connection = new Redis(connectionOptions(role));

  // ioredis emits 'error' on every reconnect attempt (every few seconds while
  // Redis is unreachable). Log the first failure, then stay quiet until the
  // connection recovers, so a down Redis does not flood the console.
  let reportedDown = false;
  connection.on('error', error => {
    if (reportedDown) {
      return;
    }
    reportedDown = true;
    console.error(`[redis:${role}] connection error (retrying in the background)`, {
      message: error.message,
    });
  });
  connection.on('ready', () => {
    if (reportedDown) {
      console.warn(`[redis:${role}] connection restored`);
    }
    reportedDown = false;
  });

  return connection;
}

/**
 * BullMQ queues re-emit every Redis connection error and print it when nobody
 * listens. The connection above already reports an outage once, so a queue
 * only logs errors that happen while Redis is up.
 */
export function logQueueErrors(emitter: NodeJS.EventEmitter, name: string, connection: Redis): void {
  emitter.on('error', (error: Error) => {
    if (connection.status !== 'ready') {
      return;
    }
    console.error(`[${name}] queue error`, { message: error.message });
  });
}

const redisConnection = createRedisConnection('producer');

export default redisConnection;
