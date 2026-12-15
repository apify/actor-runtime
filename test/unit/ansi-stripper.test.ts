import { describe, expect, it } from 'vitest';

import { createAnsiStripper } from '../../src/api/ansi-stripper.js';

const ESC = '\x1b';

function stripInChunks(chunks: string[]): string {
	const stripper = createAnsiStripper();
	return chunks.map((chunk) => stripper.write(chunk)).join('') + stripper.end();
}

describe('createAnsiStripper', () => {
	it('removes color codes and keeps the text', () => {
		expect(stripInChunks([`${ESC}[32mINFO${ESC}[39m  System info${ESC}[90m {"a":1}${ESC}[39m\n`])).toBe(
			'INFO  System info {"a":1}\n',
		);
	});

	it('passes text without escape codes through unchanged', () => {
		expect(stripInChunks(['plain line\n', 'another [not a code]\n'])).toBe('plain line\nanother [not a code]\n');
	});

	it('removes a code that a chunk boundary cuts in two, wherever the cut falls', () => {
		const text = `before ${ESC}[1;34m[actor-runtime]${ESC}[0m after\n`;
		for (let cut = 1; cut < text.length; cut++) {
			expect(stripInChunks([text.slice(0, cut), text.slice(cut)])).toBe('before [actor-runtime] after\n');
		}
	});

	it('holds nothing back once a code is complete', () => {
		const stripper = createAnsiStripper();
		expect(stripper.write(`${ESC}[34mblue${ESC}[0m`)).toBe('blue');
		expect(stripper.end()).toBe('');
	});

	it('gives back a code left unfinished when the log ends', () => {
		const stripper = createAnsiStripper();
		expect(stripper.write(`text${ESC}[3`)).toBe('text');
		expect(stripper.end()).toBe(`${ESC}[3`);
	});

	it('stops holding back an escape character that never becomes a code', () => {
		const stripper = createAnsiStripper();
		stripper.write(`${ESC}[${'1;'.repeat(200)}`);
		expect(stripper.end()).toBe('');
	});
});
