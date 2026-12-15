import { stripVTControlCharacters } from 'node:util';

/** Longer than any escape sequence a log would carry: an `ESC` never completed within this many
 * characters is not the start of one, and is passed through instead of being held back forever. */
const MAX_HELD_LENGTH = 256;

/**
 * An escape sequence the text ends in the middle of: a lone `ESC`, a CSI sequence (`ESC [`) still
 * missing its final byte, or an OSC sequence (`ESC ]`) still missing its terminator. Checked by hand
 * because `stripVTControlCharacters` removes the half it is given and leaves the other half as text.
 */
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const UNFINISHED_SEQUENCE = /\x1b(?:\[[\x20-\x3f]*|\][^\x07\x1b]*\x1b?)?$/;

/**
 * Removes ANSI escape codes from a log served in chunks, as the platform's log endpoint does unless
 * asked for `?raw=1`. Stateful, because `?stream=true` chunk boundaries fall anywhere: a sequence cut in
 * two would otherwise be left in the output as two harmless-looking halves.
 */
export interface AnsiStripper {
	/** Returns `chunk` without escape codes. A sequence the chunk ends in the middle of is held back
	 * until the next call completes it. */
	write(chunk: string): string;
	/** What is still held back, for when no further chunk will come. */
	end(): string;
}

export function createAnsiStripper(): AnsiStripper {
	let held = '';

	return {
		write(chunk) {
			const text = held + chunk;
			held = '';

			const unfinished = UNFINISHED_SEQUENCE.exec(text);
			if (!unfinished || unfinished[0].length > MAX_HELD_LENGTH) return stripVTControlCharacters(text);

			held = unfinished[0];
			return stripVTControlCharacters(text.slice(0, unfinished.index));
		},
		end() {
			const rest = held;
			held = '';
			return rest;
		},
	};
}
