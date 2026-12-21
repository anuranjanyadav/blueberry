/*--------------------------------------------------------------------------------------
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { joinPath, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IEnvironmentService } from '../../../../platform/environment/common/environment.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { QueryBuilder } from '../../../services/search/common/queryBuilder.js';
import { ISearchService } from '../../../services/search/common/search.js';
import { CodebaseSearchResult } from '../common/chatThreadServiceTypes.js';
import { chunkFile, CODEBASE_CHANNEL, CODEBASE_EMBEDDING_DIMENSIONS, CODEBASE_EMBEDDING_MODEL, CodeChunk, fuseRankings, isIndexableText, rankByKeywords, rankByMeaning, shouldIndexPath } from '../common/codebaseIndexTypes.js';

const MAX_FILES = 5_000;
const MAX_CHUNKS = 10_000;
const MAX_FILE_BYTES = 256 * 1024;
const READ_CONCURRENCY = 40;
// Small batches, so a question typed during indexing waits less than a second for its turn.
const EMBED_BATCH = 8;
const SAVE_EVERY_CHUNKS = 200;
// Embed at most this many chunks before answering (about 2 seconds on an M2).
const EMBED_FIRST = 24;

export type CodebaseIndexState = { isIndexing: boolean; done: number; total: number };

/**
 * Blueberry: finds the code most related to a question, across the open folders, for @codebase in chat.
 *
 * It ranks chunks by keywords and by meaning (embeddings from the bundled model), then merges the two.
 * Keywords are ready almost at once. Embeddings take minutes for a big project, so they are made in the
 * background and saved per chunk in the workspace's storage folder. Only changed chunks are embedded again.
 * Nothing is indexed until @codebase is first used in a window.
 */
export interface ICodebaseIndexService {
	readonly _serviceBrand: undefined;
	readonly state: CodebaseIndexState;
	readonly onDidChangeState: Event<void>;
	/** Starts building the index in the background. */
	prepare(): void;
	/** Returns code to show the model, best first, adding up to about `maxChars` characters. */
	search(query: string, maxChars: number, token: CancellationToken): Promise<CodebaseSearchResult[]>;
}

export const ICodebaseIndexService = createDecorator<ICodebaseIndexService>('blueberryCodebaseIndexService');

type IndexedFile = { uri: URI; chunks: CodeChunk[] };

class CodebaseIndexService extends Disposable implements ICodebaseIndexService {
	readonly _serviceBrand: undefined;

	private readonly _onDidChangeState = this._register(new Emitter<void>());
	readonly onDidChangeState = this._onDidChangeState.event;
	state: CodebaseIndexState = { isIndexing: false, done: 0, total: 0 };

	private files = new Map<string, IndexedFile>();
	private vectors = new Map<string, Float32Array>(); // chunk hash -> embedding
	private changedPaths = new Set<string>();
	private started = false;
	private cacheUri: URI | undefined; // the cache that `vectors` was loaded from
	private refreshing: Promise<void> = Promise.resolve();
	private embeddingInBackground = false;
	private didWarnUnavailable = false;
	private didWarnTooBig = false;
	private disposed = false;

	constructor(
		@IWorkspaceContextService private readonly workspaceService: IWorkspaceContextService,
		@IFileService private readonly fileService: IFileService,
		@ISearchService private readonly searchService: ISearchService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IEnvironmentService private readonly environmentService: IEnvironmentService,
		@IMainProcessService private readonly mainProcessService: IMainProcessService,
		@ILanguageService private readonly languageService: ILanguageService,
		@INotificationService private readonly notificationService: INotificationService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this._register(this.fileService.onDidFilesChange(e => {
			if (!this.started) { return; }
			for (const uri of [...e.rawAdded, ...e.rawUpdated, ...e.rawDeleted]) { this.changedPaths.add(uri.fsPath); }
		}));
	}

	override dispose(): void {
		this.disposed = true;
		super.dispose();
	}

	prepare(): void {
		this.refresh().then(
			() => this.embedInBackground(),
			err => this.logService.error('[Codebase] Indexing failed:', err),
		);
	}

	async search(query: string, maxChars: number, token: CancellationToken): Promise<CodebaseSearchResult[]> {
		await this.refresh();
		if (token.isCancellationRequested) { return []; }

		const entries = this.allChunks();
		const chunks = entries.map(e => e.chunk);
		const byKeyword = rankByKeywords(chunks, query);
		let byMeaning: number[] = [];
		try {
			const [queryVector] = await this.embed([`search_query: ${query.slice(0, 2_000)}`]);
			// After a few edits, catch up fully so new code can be found by meaning. During the first indexing, only do the likeliest matches.
			const missing = chunks.filter(c => !this.vectors.has(c.hash));
			await this.embedChunks(missing.length <= EMBED_FIRST ? missing : byKeyword.slice(0, EMBED_FIRST).map(i => chunks[i]), token);
			byMeaning = rankByMeaning(chunks.map(c => this.vectors.get(c.hash)), queryVector);
			if (missing.length > EMBED_FIRST) { this.embedInBackground(); }
			else if (missing.length) { this.saveCache(); }
		} catch (err) {
			this.warnUnavailable(err); // keyword results are still useful
		}
		if (token.isCancellationRequested) { return []; }

		const picked: { uri: URI; range: [number, number] }[] = [];
		let chars = 0;
		for (const i of fuseRankings(byKeyword, byMeaning)) {
			const { uri, chunk } = entries[i];
			if (picked.length && chars + chunk.text.length > maxChars) { break; }
			chars += chunk.text.length;
			// join pieces that touch, so the model sees one continuous block
			const touching = picked.find(p => p.uri === uri && (p.range[1] + 1 === chunk.range[0] || chunk.range[1] + 1 === p.range[0]));
			if (touching) {
				touching.range = [Math.min(touching.range[0], chunk.range[0]), Math.max(touching.range[1], chunk.range[1])];
			} else {
				picked.push({ uri, range: [...chunk.range] });
			}
		}
		return picked.map(p => ({ ...p, language: this.languageService.guessLanguageIdByFilepathOrFirstLine(p.uri) ?? '' }));
	}

	private allChunks(): { uri: URI; chunk: CodeChunk }[] {
		const out: { uri: URI; chunk: CodeChunk }[] = [];
		for (const { uri, chunks } of this.files.values()) {
			for (const chunk of chunks) {
				if (out.length >= MAX_CHUNKS) { return out; }
				out.push({ uri, chunk });
			}
		}
		return out;
	}

	// ---------- files ----------

	/** Brings the list of files and chunks up to date with the disk. Runs one at a time. */
	private refresh(): Promise<void> {
		return this.refreshing = this.refreshing.catch(() => { }).then(() => this.doRefresh());
	}

	private async doRefresh(): Promise<void> {
		this.started = true;
		await this.loadCache();
		const folders = this.workspaceService.getWorkspace().folders;
		if (!folders.length) {
			this.files.clear();
			return;
		}

		const changed = this.changedPaths;
		this.changedPaths = new Set();
		try {
			const query = this.instantiationService.createInstance(QueryBuilder).file(folders.map(f => f.uri), { maxResults: MAX_FILES * 2 });
			const { results } = await this.searchService.fileSearch(query, CancellationToken.None); // respects .gitignore

			const wanted: { uri: URI; path: string }[] = [];
			for (const { resource } of results) {
				const folder = this.workspaceService.getWorkspaceFolder(resource);
				const path = folder && relativePath(folder.uri, resource);
				if (path && shouldIndexPath(path)) {
					wanted.push({ uri: resource, path: folders.length > 1 ? `${folder.name}/${path}` : path });
				}
			}
			wanted.sort((a, b) => a.path < b.path ? -1 : 1);
			const tooManyFiles = wanted.length > MAX_FILES;
			wanted.length = Math.min(wanted.length, MAX_FILES);

			const next = new Map<string, IndexedFile>();
			for (let i = 0; i < wanted.length && !this.disposed; i += READ_CONCURRENCY) {
				await Promise.all(wanted.slice(i, i + READ_CONCURRENCY).map(async ({ uri, path }) => {
					const known = this.files.get(uri.fsPath);
					next.set(uri.fsPath, known && !changed.has(uri.fsPath) ? known : { uri, chunks: await this.readChunks(uri, path) });
				}));
			}
			this.files = next;

			let count = 0;
			for (const f of next.values()) { count += f.chunks.length; }
			if ((tooManyFiles || count > MAX_CHUNKS) && !this.didWarnTooBig) {
				this.didWarnTooBig = true;
				this.notificationService.info('This project is too big to index completely, so @codebase only searches part of it. Open a smaller folder to search all of it.');
			}
		} catch (err) {
			for (const p of changed) { this.changedPaths.add(p); } // try these again next time
			throw err;
		}
	}

	private async readChunks(uri: URI, path: string): Promise<CodeChunk[]> {
		try {
			const text = (await this.fileService.readFile(uri, { limits: { size: MAX_FILE_BYTES } })).value.toString();
			return isIndexableText(text) ? chunkFile(path, text) : [];
		} catch {
			return []; // deleted meanwhile, unreadable, or too large
		}
	}

	// ---------- embeddings ----------

	private async embed(texts: string[]): Promise<Float32Array[]> {
		const buffer = await this.mainProcessService.getChannel(CODEBASE_CHANNEL).call<VSBuffer>('embed', { texts });
		return toVectors(buffer.buffer, texts.length);
	}

	private async embedChunks(chunks: CodeChunk[], token: CancellationToken): Promise<void> {
		const missing = [...new Map(chunks.filter(c => !this.vectors.has(c.hash)).map(c => [c.hash, c])).values()];
		for (let i = 0; i < missing.length && !token.isCancellationRequested; i += EMBED_BATCH) {
			const batch = missing.slice(i, i + EMBED_BATCH);
			const vectors = await this.embed(batch.map(c => `search_document: ${c.text}`));
			batch.forEach((c, j) => this.vectors.set(c.hash, vectors[j]));
		}
	}

	private async embedInBackground(): Promise<void> {
		if (this.embeddingInBackground) { return; }
		this.embeddingInBackground = true;
		let unsaved = 0;
		try {
			while (!this.disposed) {
				const chunks = this.allChunks().map(e => e.chunk); // read again each time, since files can change meanwhile
				const missing = chunks.filter(c => !this.vectors.has(c.hash));
				if (!missing.length) { break; }
				this.setState({ isIndexing: true, done: chunks.length - missing.length, total: chunks.length });
				await this.embedChunks(missing.slice(0, EMBED_BATCH), CancellationToken.None);
				unsaved += EMBED_BATCH;
				if (unsaved >= SAVE_EVERY_CHUNKS) { unsaved = 0; await this.saveCache(); }
			}
			if (unsaved) { await this.saveCache(); }
		} catch (err) {
			this.warnUnavailable(err);
		} finally {
			this.embeddingInBackground = false;
			this.setState({ isIndexing: false, done: 0, total: 0 });
		}
	}

	private setState(state: CodebaseIndexState) {
		if (this.disposed) { return; }
		this.state = state;
		this._onDidChangeState.fire();
	}

	private warnUnavailable(err: unknown) {
		this.logService.error('[Codebase] Embedding failed:', err);
		if (this.didWarnUnavailable || this.disposed) { return; }
		this.didWarnUnavailable = true;
		const reason = err instanceof Error ? err.message : String(err);
		this.notificationService.warn(`@codebase is matching by keyword only, not by meaning. ${reason}`);
	}

	// ---------- cache on disk: [header length: uint32][header: JSON][vectors: float32] ----------

	private async loadCache(): Promise<void> {
		const uri = joinPath(this.environmentService.workspaceStorageHome, this.workspaceService.getWorkspace().id, 'codebaseIndex', 'embeddings.bin');
		if (this.cacheUri?.toString() === uri.toString()) { return; }
		this.cacheUri = uri;
		try {
			if (!await this.fileService.exists(uri)) { return; }
			const { value } = await this.fileService.readFile(uri);
			const headerLength = value.readUInt32LE(0);
			const header = JSON.parse(value.slice(4, 4 + headerLength).toString()) as { model: string; hashes: string[] };
			if (header.model !== CODEBASE_EMBEDDING_MODEL) { return; }
			const vectors = toVectors(value.slice(4 + headerLength).buffer, header.hashes.length);
			header.hashes.forEach((h, i) => this.vectors.set(h, vectors[i]));
		} catch (err) {
			this.logService.warn('[Codebase] Ignoring an unreadable index; it will be rebuilt:', err);
		}
	}

	private async saveCache(): Promise<void> {
		if (!this.cacheUri) { return; }
		const live = new Map<string, Float32Array>(); // leaves out code that no longer exists
		for (const { chunk } of this.allChunks()) {
			const v = this.vectors.get(chunk.hash);
			if (v) { live.set(chunk.hash, v); }
		}
		const header = VSBuffer.fromString(JSON.stringify({ model: CODEBASE_EMBEDDING_MODEL, hashes: [...live.keys()] }));
		const length = VSBuffer.alloc(4);
		length.writeUInt32LE(header.byteLength, 0);
		const data = new Float32Array(live.size * CODEBASE_EMBEDDING_DIMENSIONS);
		[...live.values()].forEach((v, i) => data.set(v, i * CODEBASE_EMBEDDING_DIMENSIONS));
		try {
			await this.fileService.writeFile(this.cacheUri, VSBuffer.concat([length, header, VSBuffer.wrap(new Uint8Array(data.buffer))]), { atomic: { postfix: '.tmp' } });
		} catch (err) {
			this.logService.warn('[Codebase] Could not save the index:', err);
		}
	}
}

const toVectors = (bytes: Uint8Array, count: number): Float32Array[] => {
	const all = new Float32Array(bytes.slice().buffer); // copied, since a view into a bigger buffer may not be 4-byte aligned
	if (all.length !== count * CODEBASE_EMBEDDING_DIMENSIONS) { throw new Error('Embeddings have the wrong size.'); }
	return Array.from({ length: count }, (_, i) => all.subarray(i * CODEBASE_EMBEDDING_DIMENSIONS, (i + 1) * CODEBASE_EMBEDDING_DIMENSIONS));
};

registerSingleton(ICodebaseIndexService, CodebaseIndexService, InstantiationType.Delayed);
