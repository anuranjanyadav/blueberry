/*--------------------------------------------------------------------------------------
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { chunkFile, fuseRankings, isIndexableText, rankByKeywords, rankByMeaning, shouldIndexPath, tokenize } from '../../common/codebaseIndexTypes.js';

suite('Blueberry - codebase index', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('chunks cover every line with code exactly once, in order', () => {
		const lines = Array.from({ length: 400 }, (_, i) => i % 9 === 0 ? '' : i % 9 === 1 ? `function f${i}() {` : `\tdoSomething(${i});`);
		const chunks = chunkFile('src/a.ts', lines.join('\n'));
		assert.ok(chunks.length > 3);
		let next = 1;
		for (const c of chunks) {
			assert.strictEqual(c.range[0], next);
			assert.ok(c.range[1] >= c.range[0]);
			assert.strictEqual(c.text, 'src/a.ts\n' + lines.slice(c.range[0] - 1, c.range[1]).join('\n'));
			next = c.range[1] + 1;
		}
		assert.strictEqual(next, 401);
	});

	test('a line longer than a chunk still makes progress, and its embedded text is capped', () => {
		const chunks = chunkFile('a.txt', ['x'.repeat(9000), 'short', ''].join('\n'));
		assert.deepStrictEqual(chunks.map(c => c.range[0]), [1, 2]);
		assert.ok(chunks[0].text.length <= 3000);
	});

	test('editing one part of a file keeps the hash of earlier chunks', () => {
		const lines = Array.from({ length: 300 }, (_, i) => `const value${i} = ${i};`);
		const before = chunkFile('a.ts', lines.join('\n'));
		lines[299] = 'const changed = true;';
		const after = chunkFile('a.ts', lines.join('\n'));
		assert.strictEqual(after[0].hash, before[0].hash);
		assert.notStrictEqual(after[after.length - 1].hash, before[before.length - 1].hash);
	});

	test('tokenize splits identifiers and drops filler words', () => {
		assert.deepStrictEqual(tokenize('where is the getUserName'), ['user', 'name', 'getusername']);
		assert.deepStrictEqual(tokenize('parseHTTPResponse'), ['parse', 'http', 'response', 'parsehttpresponse']);
		assert.deepStrictEqual(tokenize('retries'), tokenize('retry'));
	});

	test('keyword ranking puts the matching chunk first and leaves out misses', () => {
		const chunks = [
			...chunkFile('cart.ts', 'export const total = (items) => items.length;'),
			...chunkFile('auth.ts', 'export const loginUser = (password) => checkPassword(password);'),
		];
		assert.deepStrictEqual(rankByKeywords(chunks, 'how do passwords get checked?'), [1]);
		assert.deepStrictEqual(rankByKeywords(chunks, 'the of and'), []);
	});

	test('meaning ranking skips chunks that are not embedded yet', () => {
		const v = (...n: number[]) => new Float32Array(n);
		assert.deepStrictEqual(rankByMeaning([v(0, 1), undefined, v(1, 0)], v(1, 0)), [2, 0]);
	});

	test('fusion prefers items that rank well in both lists', () => {
		assert.strictEqual(fuseRankings([1, 2, 3], [4, 2, 5])[0], 2);
		assert.deepStrictEqual(fuseRankings([3, 1], []), [3, 1]);
	});

	test('the best match by meaning stays first without any keyword match', () => {
		const others = Array.from({ length: 40 }, (_, i) => i + 1);
		assert.strictEqual(fuseRankings(others, [99, ...[...others].reverse()])[0], 99);
	});

	test('skips binaries, lock files, dependencies and secrets', () => {
		for (const p of ['logo.png', 'package-lock.json', 'a/node_modules/b/index.js', '.env', 'app/.env.local', 'dist/x.min.js', 'server.pem']) {
			assert.strictEqual(shouldIndexPath(p), false, p);
		}
		for (const p of ['src/a.ts', 'Makefile', 'README.md', 'src/environment.ts']) {
			assert.strictEqual(shouldIndexPath(p), true, p);
		}
		assert.strictEqual(isIndexableText('a\0b'), false);
		assert.strictEqual(isIndexableText('x'.repeat(5000)), false);
		assert.strictEqual(isIndexableText('const a = 1;\n'), true);
	});
});
