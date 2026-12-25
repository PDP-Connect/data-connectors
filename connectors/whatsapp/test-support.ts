// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

function zipHeader(signature: number, size: number): Buffer {
	const header = Buffer.alloc(size);
	header.writeUInt32LE(signature, 0);
	return header;
}

/** A zip with every entry stored, not compressed. */
export function makeStoredZip(
	entries: readonly { name: string; data: string | Buffer }[],
): Buffer {
	const chunks: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const data = Buffer.isBuffer(entry.data)
			? entry.data
			: Buffer.from(entry.data, "utf8");
		const local = zipHeader(0x04_03_4b_50, 30);
		local.writeUInt16LE(0x08_00, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt32LE(0, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		chunks.push(local, name, data);

		const directory = zipHeader(0x02_01_4b_50, 46);
		directory.writeUInt16LE(20, 4);
		directory.writeUInt16LE(20, 6);
		directory.writeUInt16LE(0x08_00, 8);
		directory.writeUInt16LE(0, 10);
		directory.writeUInt32LE(0, 16);
		directory.writeUInt32LE(data.length, 20);
		directory.writeUInt32LE(data.length, 24);
		directory.writeUInt16LE(name.length, 28);
		directory.writeUInt32LE(offset, 42);
		central.push(directory, name);
		offset += local.length + name.length + data.length;
	}
	const centralStart = offset;
	const centralBytes = Buffer.concat(central);
	const end = zipHeader(0x06_05_4b_50, 22);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralBytes.length, 12);
	end.writeUInt32LE(centralStart, 16);
	return Buffer.concat([...chunks, centralBytes, end]);
}
