/*--------------------------------------------------------------------------------------
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { Event } from '../../../../base/common/event.js';
import { IServerChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { CODEBASE_EMBEDDING_DIMENSIONS, CODEBASE_EMBEDDING_MODEL } from '../common/codebaseIndexTypes.js';
import { BLUEBERRY_OLLAMA_HOST, BLUEBERRY_OLLAMA_PORT } from './ollamaProcessManager.js';

const REQUEST_TIMEOUT_MS = 60_000;
const SERVER_START_WAIT_MS = 10_000;

/**
 * Turns text into embeddings with Blueberry's private Ollama server.
 * This always uses the bundled server, even if chat is set to another provider, so indexing never sends code off the Mac.
 */
export class CodebaseEmbeddingChannel implements IServerChannel {
	listen(_: unknown, event: string): Event<any> {
		throw new Error(`Event not found: ${event}`);
	}

	async call(_: unknown, command: string, params: any): Promise<any> {
		if (command === 'embed') { return this.embed(params.texts); }
		throw new Error(`Command not found: ${command}`);
	}

	/** Returns all vectors back to back, as float32. */
	private async embed(texts: string[]): Promise<VSBuffer> {
		const response = await this.post(JSON.stringify({
			model: CODEBASE_EMBEDDING_MODEL,
			input: texts,
			truncate: true,
			options: { num_ctx: 2048 },
		}));
		if (!response.ok) {
			const body = await response.text();
			throw new Error(response.status === 404
				? `The embedding model ${CODEBASE_EMBEDDING_MODEL} is not installed.`
				: `The local AI server could not index code (${response.status}): ${body.slice(0, 300)}`);
		}
		const { embeddings } = await response.json() as { embeddings: number[][] };
		if (embeddings?.length !== texts.length || embeddings.some(e => e.length !== CODEBASE_EMBEDDING_DIMENSIONS)) {
			throw new Error('The local AI server returned unexpected embeddings.');
		}
		const out = new Float32Array(texts.length * CODEBASE_EMBEDDING_DIMENSIONS);
		embeddings.forEach((e, i) => out.set(e, i * CODEBASE_EMBEDDING_DIMENSIONS));
		return VSBuffer.wrap(new Uint8Array(out.buffer));
	}

	private async post(body: string): Promise<Response> {
		const deadline = Date.now() + SERVER_START_WAIT_MS;
		while (true) {
			try {
				return await fetch(`http://${BLUEBERRY_OLLAMA_HOST}:${BLUEBERRY_OLLAMA_PORT}/api/embed`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body,
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
			} catch (e) {
				// Right after launch the server may not be listening yet.
				const refused = (e as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED';
				if (!refused || Date.now() > deadline) {
					throw new Error(refused ? 'The local AI server is not running.' : `The local AI server did not respond: ${e}`);
				}
				await new Promise(r => setTimeout(r, 500));
			}
		}
	}
}
