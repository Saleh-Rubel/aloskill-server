/* eslint-disable @typescript-eslint/require-await */
/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/no-unnecessary-condition*/

import 'dotenv/config';
import type { Express } from 'express';
import { type Server } from 'http';
import { createServer } from 'node:http';
import app from './app.js';
import { connectDatabase } from './config/database.js';
import { config } from './config/env.js';
import './utils/cron.js';
import { realtimeService } from './realtime/realtime.service.js';

// Server state management
let server: Server | null = null;
let isShuttingDown = false;
let healthCheckTimer: NodeJS.Timeout | null = null;

// Configuration constants
const SHUTDOWN_TIMEOUT = 30000; // 30 seconds
const HEALTH_CHECK_INTERVAL = 60000; // 1 minute
const SERVER_TIMEOUT = 30000; // 30 seconds

/**
 * Validate required environment variables
 */
const validateEnvironment = (): void => {

  const requiredEnvVars = ['PORT', 'NODE_ENV', 'DATABASE_URL'];
  const missingVars = requiredEnvVars.filter(varName => !process.env[varName]);

  if (missingVars.length > 0) {
    console.error(`  ❌ Missing: ${missingVars.join(', ')}`);
    throw new Error(`Missing required environment variables: ${missingVars.join(', ')}`);
  }

  // Validate PORT is a valid number
  const port = parseInt(config.PORT);
  if (isNaN(port) || port < 1 || port > 65535) {
    console.error(`  ❌ Invalid PORT: ${config.PORT}`);
    throw new Error(`Invalid PORT value: ${config.PORT}`);
  }

};

/**
 * Initialize database connection with health check
 */
const initializeDatabase = async (): Promise<void> => {

  try {
    await connectDatabase();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`  ❌ Database error: ${errorMessage}`);
    throw new Error(`Database initialization failed: ${errorMessage}`);
  }
};

/**
 * Start the HTTP server
 */
const startHttpServer = async (): Promise<void> => {

  return new Promise((resolve, reject) => {
    try {
      const expressApp = app as unknown as Express;

      server = createServer(expressApp);
      realtimeService.initialize(server);
      // No host argument: Node listens on both IPv6 and IPv4 when it can.
      // Binding to '0.0.0.0' only (IPv4) makes clients that resolve
      // "localhost" to ::1 (Windows, Node 18+) fail first and then retry on
      // 127.0.0.1, which adds a delay to every new connection.
      server.listen(parseInt(config.PORT), () => {
        console.log(`✅ Server listening on port ${config.PORT} (${config.NODE_ENV})`);
        resolve();
      });

      // Handle server startup errors
      server.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
          console.error(`  ❌ Port ${config.PORT} is already in use`);
          reject(new Error(`Port ${config.PORT} is already in use`));
        } else if (error.code === 'EACCES') {
          console.error(`  ❌ Permission denied for port ${config.PORT}`);
          reject(new Error(`Permission denied for port ${config.PORT}`));
        } else {
          console.error(`  ❌ Server error: ${error.message}`);
          reject(new Error(`HTTP server startup failed: ${error.message}`));
        }
      });

      // Configure server settings
      if (server) {
        server.timeout = SERVER_TIMEOUT;

        // Handle runtime server errors
        server.on('error', error => {
          console.error('🚨 Server runtime error:', error);
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`  ❌ Failed to create server: ${errorMessage}`);
      reject(new Error(`Failed to create HTTP server: ${errorMessage}`));
    }
  });
};

/**
 * Perform system health check
 */
const performHealthCheck = async (): Promise<boolean> => {
  try {
    // Check if HTTP server is listening
    // eslint-disable-next-line @typescript-eslint/prefer-optional-chain
    if (!server || !server.listening) {
      console.warn('⚠️ HTTP server is not listening');
      return false;
    }

    // Check memory usage
    const memoryUsage = process.memoryUsage();
    const memoryThresholdMB = 512; // 512MB threshold
    const currentMemoryMB = Math.round(memoryUsage.heapUsed / 1024 / 1024);

    if (currentMemoryMB > memoryThresholdMB) {
      console.warn(`⚠️ High memory usage detected: ${currentMemoryMB}MB`);
    }

    return true;
  } catch (error) {
    console.error('❌ Health check failed:', error);
    return false;
  }
};

/**
 * Start periodic health monitoring
 */
const startHealthMonitoring = (): void => {

  healthCheckTimer = setInterval(() => {
    performHealthCheck()
      .then(isHealthy => {
        if (!isHealthy) {
          console.warn('⚠️ System health check failed');
        }
      })
      .catch(error => {
        console.error('❌ Health check error:', error);
      });
  }, HEALTH_CHECK_INTERVAL);

};

/**
 * Stop health monitoring
 */
const stopHealthMonitoring = (): void => {
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
    healthCheckTimer = null;
  }
};

/**
 * Close HTTP server
 */
const closeHttpServer = async (): Promise<void> => {
  if (!server) return;
  await realtimeService.close();
  server = null;
};

/**
 * Perform graceful shutdown
 */
const performGracefulShutdown = async (): Promise<void> => {

  const shutdownSteps = [
    { name: 'Stop health monitoring', action: stopHealthMonitoring },
    { name: 'Close HTTP server', action: closeHttpServer },
    // { name: 'Close database connections', action: closeDatabaseConnections },
  ];

  for (const step of shutdownSteps) {
    try {
      step.action();
    } catch (error) {
      console.error(`❌ Failed to ${step.name}:`, error);
      // Continue with other shutdown steps
    }
  }
};

/**
 * Graceful shutdown with timeout
 */
const gracefulShutdown = async (): Promise<void> => {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;

  const shutdownPromise = performGracefulShutdown();
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new Error(`Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT}ms`));
    }, SHUTDOWN_TIMEOUT);
  });

  try {
    await Promise.race([shutdownPromise, timeoutPromise]);
    process.exit(0);
  } catch (error) {
    console.error('❌ Shutdown error:', error);
    process.exit(1);
  }
};

/**
 * Setup process signal handlers
 */
const setupSignalHandlers = (): void => {

  // Handle termination signals
  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGUSR2'];

  signals.forEach(signal => {
    process.on(signal, () => {
      gracefulShutdown().catch(() => {
        process.exit(1);
      });
    });
  });

  // Handle uncaught exceptions
  process.on('uncaughtException', error => {
    console.error('🚨 Uncaught Exception:', error);
    gracefulShutdown().catch(() => {
      process.exit(1);
    });
  });

  // Handle unhandled promise rejections
  process.on('unhandledRejection', (reason, promise) => {
    console.error('🚨 Unhandled Rejection at:', promise, 'reason:', reason);
    gracefulShutdown().catch(() => {
      process.exit(1);
    });
  });

};

/**
 * Main server startup function
 */
const startServer = async (): Promise<void> => {
  try {

    // Step 1: Validate environment
    validateEnvironment();

    // Step 2: Initialize database
    await initializeDatabase();

    // Step 3: Start HTTP server
    await startHttpServer();

    // Step 4: Start health monitoring
    startHealthMonitoring();

    // Step 5: Setup signal handlers
    setupSignalHandlers();

    // Server started successfully
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : '';

    console.error(`❌ Server startup failed: ${errorMessage}`);
    if (errorStack) {
      console.error('Stack trace:');
      console.error(errorStack);
    }

    // Cleanup on startup failure
    await performGracefulShutdown().catch(cleanupError => {
      console.error('❌ Cleanup error:', cleanupError);
    });

    process.exit(1);
  }
};

// Start the server if this file is run directly
// Check if this file is being run directly (ES module equivalent of require.main === module)
// const isMainModule = import.meta.url === `file://${process.argv[1]}`;

// const isMainModule =
//   config.NODE_ENV === 'development' && process.argv.some(arg => arg.includes('server.ts'));

// if (isMainModule) {
//   startServer().catch(error => {
//     console.error('💥 Fatal error during server startup:', error);
//     process.exit(1);
//   });
// }

// Start the server
startServer().catch(error => {
  console.error('💥 Fatal error during server startup:', error);
  process.exit(1);
});
export default startServer;
