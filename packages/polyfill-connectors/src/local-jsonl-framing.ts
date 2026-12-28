// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** LF framing only: each completed buffer includes the terminating LF. */
export class LocalJsonlFramer {
	private pending: Buffer[] = [];

	*push(buffer: Buffer): Generator<Buffer> {
		// Search each new piece once and join accumulated pieces only when a
		// complete line arrives. A long line never rescans its growing prefix.
		let start = 0;
		let lineEnd = buffer.indexOf(0x0a, start);
		while (lineEnd !== -1) {
			const tail = buffer.subarray(start, lineEnd + 1);
			const line =
				this.pending.length === 0
					? tail
					: Buffer.concat([...this.pending, tail]);
			this.pending = [];
			yield line;
			start = lineEnd + 1;
			lineEnd = buffer.indexOf(0x0a, start);
		}
		if (start < buffer.length) {
			this.pending.push(buffer.subarray(start));
		}
	}

	incomplete(): Buffer | undefined {
		if (this.pending.length === 0) return undefined;
		return this.pending.length === 1
			? this.pending[0]
			: Buffer.concat(this.pending);
	}
}
