/** Base64 helpers that work in Workers and Node (no Buffer). */
export function bytesToBase64(bytes: Uint8Array): string {
	let bin = "";
	const CH = 0x8000;
	for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode(...bytes.subarray(i, i + CH));
	return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export function utf8ToBase64(s: string): string {
	return bytesToBase64(new TextEncoder().encode(s));
}
