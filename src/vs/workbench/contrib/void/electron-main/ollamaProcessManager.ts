/*--------------------------------------------------------------------------------------
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { spawn, ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { Socket } from 'net';
import { ILogService } from '../../../../platform/log/common/log.js';

/**
 * Blueberry runs its own private Ollama server, separate from any Ollama the user may have installed:
 * - it listens on 127.0.0.1:11435 (Ollama's usual port is 11434), so the two never clash
 * - it uses the Ollama binary and model files shipped inside Blueberry.app
 * It starts when the editor opens and stops when the editor quits.
 * Set BLUEBERRY_DISABLE_OLLAMA=1 to turn this off (e.g. to point Blueberry at your own server).
 */
export const BLUEBERRY_OLLAMA_HOST = '127.0.0.1';
export const BLUEBERRY_OLLAMA_PORT = 11435;

// Used only when no bundled Ollama is found (e.g. a dev build without `.build/ollama`).
// Apps launched from Finder/Dock get a minimal PATH, so check the usual install locations directly.
const SYSTEM_OLLAMA_CANDIDATES = [
	'/Applications/Ollama.app/Contents/Resources/ollama',
	'/opt/homebrew/bin/ollama',
	'/usr/local/bin/ollama',
	'/usr/bin/ollama',
];

const isPortOpen = (host: string, port: number, timeoutMs = 500): Promise<boolean> => new Promise(resolve => {
	const socket = new Socket();
	const done = (open: boolean) => { socket.destroy(); resolve(open); };
	socket.setTimeout(timeoutMs);
	socket.once('connect', () => done(true));
	socket.once('timeout', () => done(false));
	socket.once('error', () => done(false));
	socket.connect(port, host);
});

/** The folder holding the bundled `ollama` binary and `models/`, if this build has one. */
const findBundledOllamaDir = (appRoot: string): string | undefined => {
	const candidates = [
		join(appRoot, '..', 'ollama'),      // packaged: Blueberry.app/Contents/Resources/ollama
		join(appRoot, '.build', 'ollama'),  // dev: <repo>/.build/ollama (staged by scripts/blueberry/fetch-ollama.sh)
	];
	return candidates.find(dir => existsSync(join(dir, 'ollama')));
};

// How often to check that the AI server is still up. If another Blueberry window shared its server
// with us and then quit, or the server crashed, we start our own within this time.
const HEALTH_CHECK_INTERVAL_MS = 5_000;
// Stop restarting after this many starts in a row that never came up, so a broken install doesn't loop forever.
const MAX_FAILED_STARTS = 5;

export class OllamaProcessManager {
	private proc: ChildProcess | undefined;
	private healthCheck: ReturnType<typeof setInterval> | undefined;
	private checking = false;
	private stopped = false;
	private reusing = false;
	private failedStarts = 0;

	constructor(
		private readonly appRoot: string,
		private readonly logService: ILogService,
	) { }

	async start(): Promise<void> {
		if (process.env.BLUEBERRY_DISABLE_OLLAMA) {
			return;
		}
		// Last-resort cleanup if the main process exits without a normal shutdown.
		process.once('exit', () => this.stop());

		await this.ensureRunning();
		this.healthCheck = setInterval(() => { this.ensureRunning().catch(err => this.logService.error('[Ollama] Health check failed:', err)); }, HEALTH_CHECK_INTERVAL_MS);
		this.healthCheck.unref?.();
	}

	/** Makes sure a server is listening on Blueberry's port, starting our own if there is none. */
	private async ensureRunning(): Promise<void> {
		if (this.stopped || this.checking) {
			return;
		}
		this.checking = true;
		try {
			if (await isPortOpen(BLUEBERRY_OLLAMA_HOST, BLUEBERRY_OLLAMA_PORT)) {
				this.failedStarts = 0;
				if (!this.proc && !this.reusing) {
					this.reusing = true;
					this.logService.info(`[Ollama] Port ${BLUEBERRY_OLLAMA_PORT} already in use; reusing that server.`);
				}
				return;
			}
			if (this.proc && this.proc.exitCode === null) {
				return; // our server is still starting up
			}
			if (this.failedStarts >= MAX_FAILED_STARTS) {
				return;
			}
			if (this.reusing) {
				this.logService.info('[Ollama] The shared server went away; starting our own.');
				this.reusing = false;
			}
			this.failedStarts++;
			if (this.failedStarts === MAX_FAILED_STARTS) {
				this.logService.warn(`[Ollama] Server failed to start ${MAX_FAILED_STARTS} times in a row; giving up until Blueberry restarts.`);
			}
			this.spawnServer();
		} finally {
			this.checking = false;
		}
	}

	private spawnServer(): void {
		const bundledDir = findBundledOllamaDir(this.appRoot);
		const bin = bundledDir ? join(bundledDir, 'ollama') : SYSTEM_OLLAMA_CANDIDATES.find(p => existsSync(p));
		if (!bin) {
			this.logService.warn('[Ollama] No bundled or installed ollama binary found; local AI is unavailable.');
			this.failedStarts = MAX_FAILED_STARTS; // nothing to retry
			return;
		}

		const env: NodeJS.ProcessEnv = {
			...process.env,
			OLLAMA_HOST: `${BLUEBERRY_OLLAMA_HOST}:${BLUEBERRY_OLLAMA_PORT}`,
			OLLAMA_NOPRUNE: '1', // bundled models live in a read-only app bundle; never try to delete files there
			OLLAMA_NO_CLOUD: '1', // fully offline: without this, ollama keeps a connection open to ollama.com's cloud service
			// Ollama's own default is 4096 tokens on Macs with less memory, and it silently drops the start of longer prompts.
			// Must match the bundled model's contextWindow in modelCapabilities.ts.
			OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH ?? '8192',
		};
		const modelsDir = bundledDir && join(bundledDir, 'models');
		if (modelsDir && existsSync(modelsDir)) {
			env.OLLAMA_MODELS = modelsDir;
		}

		const proc = spawn(bin, ['serve'], { stdio: 'ignore', env });
		proc.once('error', err => this.logService.error('[Ollama] Failed to start:', err));
		proc.once('exit', code => {
			this.logService.info(`[Ollama] Server exited (code ${code}).`);
			if (this.proc === proc) { this.proc = undefined; }
		});
		this.proc = proc;
		this.logService.info(`[Ollama] Started server (pid ${proc.pid}) from ${bin} on port ${BLUEBERRY_OLLAMA_PORT}; models: ${env.OLLAMA_MODELS ?? '~/.ollama/models'}.`);
	}

	/** Stops the health check, and the server only if this editor started it. */
	stop(): void {
		this.stopped = true;
		if (this.healthCheck) {
			clearInterval(this.healthCheck);
			this.healthCheck = undefined;
		}
		const proc = this.proc;
		if (!proc || proc.exitCode !== null) {
			return;
		}
		this.proc = undefined;
		this.logService.info(`[Ollama] Stopping server (pid ${proc.pid}).`);
		proc.kill('SIGTERM'); // ollama shuts down its model runners on SIGTERM
	}
}
