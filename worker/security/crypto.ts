/**
 * AES-GCM encryption for settings stored in D1. The key comes from the MASTER_KEY Cloudflare Secret
 * (any string of 32+ characters; it is stretched with SHA-256). Values look like "enc:v1:<iv>:<data>".
 * Without MASTER_KEY, values stay as they are (old behaviour) so nothing breaks.
 */
const PREFIX = "enc:v1:";
const keyCache = new Map<string, Promise<CryptoKey>>();

export function masterKeyOk(k: string | undefined): k is string {
	return typeof k === "string" && k.length >= 32;
}

function b64(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}
function unb64(s: string): Uint8Array {
	const bin = atob(s);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function getKey(master: string): Promise<CryptoKey> {
	let k = keyCache.get(master);
	if (!k) {
		k = crypto.subtle
			.digest("SHA-256", new TextEncoder().encode("stb-config-v1:" + master))
			.then((raw) => crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]));
		keyCache.set(master, k);
	}
	return k;
}

export const isEncrypted = (v: string) => v.startsWith(PREFIX);

export async function encryptValue(master: string, plain: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await getKey(master), new TextEncoder().encode(plain));
	return `${PREFIX}${b64(iv)}:${b64(new Uint8Array(ct))}`;
}

/** Returns null if the value cannot be decrypted (wrong or missing key). */
export async function decryptValue(master: string | undefined, stored: string): Promise<string | null> {
	if (!isEncrypted(stored)) return stored;
	if (!masterKeyOk(master)) return null;
	const [ivS, ctS] = stored.slice(PREFIX.length).split(":");
	try {
		const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(ivS ?? "") }, await getKey(master), unb64(ctS ?? ""));
		return new TextDecoder().decode(pt);
	} catch {
		return null;
	}
}
