/*--------------------------------------------------------------------------------------
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { StringSHA1 } from '../../../../base/common/hash.js';

// The pure parts of @codebase search: splitting files into chunks, keyword scoring, and merging rankings.

/** Bundled by scripts/blueberry/fetch-ollama.sh (nomic-embed-text v1.5, Apache 2.0). Keep the two in sync. */
export const CODEBASE_EMBEDDING_MODEL = 'nomic-embed-text:v1.5';
export const CODEBASE_EMBEDDING_DIMENSIONS = 768;
export const CODEBASE_CHANNEL = 'blueberry-channel-codebase';

const MAX_CHUNK_CHARS = 1_500;
// Token-dense text (e.g. a very long line) is cut here, to stay inside the embedding model's 2048-token window.
const MAX_EMBED_CHARS = 3_000;

export type CodeChunk = {
	/** 1-indexed, inclusive */
	range: [number, number];
	/** What gets embedded: the file's path, then the code. */
	text: string;
	/** Identifies `text`, so unchanged code is never embedded twice. */
	hash: string;
	/** How often each keyword appears. */
	terms: Map<string, number>;
	termCount: number;
};

const SKIPPED_EXTENSIONS = new Set([
	'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'icns', 'bmp', 'svg', 'pdf', 'psd',
	'mp3', 'mp4', 'wav', 'mov', 'webm', 'woff', 'woff2', 'ttf', 'otf', 'eot',
	'zip', 'gz', 'tar', 'tgz', '7z', 'dmg', 'jar', 'exe', 'dll', 'dylib', 'so', 'o', 'a', 'class', 'pyc', 'wasm', 'bin', 'node',
	'sqlite', 'db', 'parquet', 'onnx', 'gguf', 'map', 'lock', 'snap', 'csv', 'tsv', 'log',
	'pem', 'key', 'p12', 'pfx', 'keystore',
]);
const SKIPPED_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'go.sum', '.ds_store']);
const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__']);

/** Leaves out binaries, generated files and files that usually hold secrets. .gitignore is applied separately. */
export const shouldIndexPath = (relativePath: string): boolean => {
	const parts = relativePath.toLowerCase().split(/[\\/]/);
	const name = parts[parts.length - 1];
	if (parts.slice(0, -1).some(p => SKIPPED_FOLDERS.has(p))) { return false; }
	if (SKIPPED_NAMES.has(name) || /^\.env(\.|$)/.test(name) || /\.min\.(js|css)$/.test(name)) { return false; }
	const dot = name.lastIndexOf('.');
	return dot === -1 || !SKIPPED_EXTENSIONS.has(name.slice(dot + 1));
};

export const isIndexableText = (text: string): boolean => {
	if (!text.trim() || text.includes('\0')) { return false; }
	return text.length / text.split('\n').length < 300; // longer lines on average means minified or data
};

const STOP_WORDS = new Set(('a an and are as at be by can do does for from get has have how i if in into is it its me my no not of on or our set so ' +
	'that the their then there these this to us use used was we what when where which who why will with you your ' +
	'const let var function return new import export default code file codebase').split(' '));

const stem = (w: string): string => {
	if (w.length > 4 && w.endsWith('ies')) { return w.slice(0, -3) + 'y'; }
	if (w.length > 5 && w.endsWith('ing')) { return w.slice(0, -3); }
	if (w.length > 4 && w.endsWith('ed')) { return w.slice(0, -2); }
	if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) { return w.slice(0, -1); }
	return w;
};

/** Splits text into lowercase keywords, breaking up identifiers: `getUserName` gives get, user, name and getusername. */
export const tokenize = (text: string): string[] => {
	const out: string[] = [];
	for (const [word] of text.matchAll(/[\p{L}\p{N}]+/gu)) {
		const parts = word.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?[\p{Ll}\p{Lo}]+|\p{N}+/gu) ?? [word];
		for (const p of parts.length > 1 ? [...parts, word] : [word]) {
			const lower = p.toLowerCase();
			if (lower.length > 1 && lower.length < 60 && !STOP_WORDS.has(lower)) { out.push(stem(lower)); }
		}
	}
	return out;
};

/** Splits a file into pieces of up to ~1500 characters, preferring to cut before top-level code or after a blank line. */
export const chunkFile = (relativePath: string, content: string): CodeChunk[] => {
	const lines = content.split(/\r?\n/);
	const pathTerms = tokenize(relativePath);
	const chunks: CodeChunk[] = [];
	let start = 0;
	while (start < lines.length) {
		let end = start;
		let size = 0;
		while (end < lines.length && (end === start || size + lines[end].length + 1 <= MAX_CHUNK_CHARS)) {
			size += lines[end].length + 1;
			end++;
		}
		if (end < lines.length) {
			for (let i = end; i > start + (end - start) / 2; i--) {
				const startsTopLevel = /^[^\s})\]]/.test(lines[i]);
				if (startsTopLevel || !lines[i - 1].trim()) { end = i; break; }
			}
		}
		const body = lines.slice(start, end).join('\n');
		if (/[\p{L}\p{N}]/u.test(body)) {
			const text = `${relativePath}\n${body}`.slice(0, MAX_EMBED_CHARS);
			const sha = new StringSHA1();
			sha.update(text);
			const terms = new Map<string, number>();
			const tokens = [...pathTerms, ...tokenize(body)];
			for (const t of tokens) { terms.set(t, (terms.get(t) ?? 0) + 1); }
			chunks.push({ range: [start + 1, end], text, hash: sha.digest(), terms, termCount: tokens.length });
		}
		start = end;
	}
	return chunks;
};

/** Ranks chunks by keyword match (BM25), best first. Returns indexes into `chunks`; chunks without a match are left out. */
export const rankByKeywords = (chunks: readonly CodeChunk[], query: string): number[] => {
	const queryTerms = [...new Set(tokenize(query))];
	if (!queryTerms.length || !chunks.length) { return []; }
	const avgLength = chunks.reduce((sum, c) => sum + c.termCount, 0) / chunks.length || 1;
	const scores = new Float64Array(chunks.length);
	for (const term of queryTerms) {
		let containing = 0;
		for (const c of chunks) { if (c.terms.has(term)) { containing++; } }
		if (!containing) { continue; }
		const idf = Math.log(1 + (chunks.length - containing + 0.5) / (containing + 0.5));
		chunks.forEach((c, i) => {
			const tf = c.terms.get(term);
			if (tf) { scores[i] += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * c.termCount / avgLength)); }
		});
	}
	return [...scores.keys()].filter(i => scores[i] > 0).sort((a, b) => scores[b] - scores[a]);
};

/** Ranks chunks by meaning, best first. Chunks without an embedding yet are left out. Embeddings are unit length. */
export const rankByMeaning = (vectors: readonly (Float32Array | undefined)[], query: Float32Array): number[] => {
	const scored: [number, number][] = [];
	vectors.forEach((v, i) => {
		if (!v) { return; }
		let dot = 0;
		for (let d = 0; d < query.length; d++) { dot += v[d] * query[d]; }
		scored.push([i, dot]);
	});
	return scored.sort((a, b) => b[1] - a[1]).map(([i]) => i);
};

/**
 * Merges the two rankings with reciprocal rank fusion: items at the top of either list win, items high in both win most.
 * Keywords count a bit less, since a question's everyday words also match unrelated code. The small constant keeps a
 * clear best match by meaning on top even when no keyword matches. Both were picked by trying a set of labelled questions.
 */
export const fuseRankings = (byKeyword: readonly number[], byMeaning: readonly number[], depth = 100): number[] => {
	const scores = new Map<number, number>();
	for (const [ranking, weight] of [[byMeaning, 1], [byKeyword, 0.7]] as const) {
		ranking.slice(0, depth).forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + weight / (5 + rank)));
	}
	return [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
};
