// Pure terminal text escaping & safe OAuth URL checks (zero Ink/React imports).

const hex = (code: number): string => `⟦U+${code.toString(16).toUpperCase().padStart(4, "0")}⟧`;

// C0 except tab and newline, DEL, C1, bidi controls, zero-width and format characters, and tag characters.
// A zero-width joiner passes only between two pictographs (a modifier or variation selector may precede it); anywhere else it is marked.
const UNSAFE = /[\u0000-\u0008\u000B-\u001A\u001C-\u001F\u007F-\u009F\u{AD}\u{61C}\u{200B}\u{200C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}]|[\u{E0000}-\u{E007F}]|(?<!\p{Extended_Pictographic}[\u{FE0F}\u{1F3FB}-\u{1F3FF}]?)\u{200D}|\u{200D}(?!\p{Extended_Pictographic})/gu;

function isSafeFastText(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c >= 0x20 && c <= 0x7e) continue;
		if (c === 0x0a) continue;
		if (c >= 0x2100 && c <= 0x27ff) continue;
		return false;
	}
	return true;
}

export function sanitizeTerminal(text: string): string {
	if (isSafeFastText(text)) return text;
	return text
		.replace(/\r\n?/gu, "\n")
		.replace(/\t/gu, "    ")
		.replace(/\u001B/gu, "␛")
		.replace(UNSAFE, (char) => hex(char.codePointAt(0)!));
}

/**
 * An OAuth URL is shown and opened only when it parses as https, or as http on a loopback host. Only the
 * parsed `href` is passed to the launcher, never the original string.
 */
export function safeAuthUrl(value: string): string | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.username !== "" || url.password !== "") return undefined;
	if (url.protocol === "https:") return url.href;
	if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(url.hostname))) return url.href;
	return undefined;
}
