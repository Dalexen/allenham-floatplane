import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Fill in anything missing from `data` with a copy from `defaults`. */
const withDefaults = (data: Record<string, unknown>, defaults: Record<string, unknown>) => {
	for (const [key, value] of Object.entries(defaults)) {
		if (data[key] === undefined) data[key] = structuredClone(value);
		else if (isObject(value) && isObject(data[key])) withDefaults(data[key], value);
	}
	return data;
};

/**
 * An object kept in a JSON file. Written to a temporary file first, then
 * renamed over the old one, so a power cut never leaves half a file.
 */
export class JsonFile<T extends object> {
	public readonly data: T;
	private timer?: NodeJS.Timeout;

	constructor(
		private readonly path: string,
		defaults: T,
		private readonly mode = 0o600,
	) {
		mkdirSync(dirname(path), { recursive: true });
		let loaded: unknown = {};
		try {
			loaded = JSON.parse(readFileSync(path, "utf8"));
		} catch (err) {
			// No file yet is fine. A damaged one is kept aside, not overwritten.
			if ((<NodeJS.ErrnoException>err).code !== "ENOENT") {
				console.error(`${path} can't be read (${(<Error>err).message}); starting fresh and keeping the old one as ${path}.damaged`);
				renameSync(path, `${path}.damaged`);
			}
		}
		this.data = <T>withDefaults(isObject(loaded) ? loaded : {}, <Record<string, unknown>>defaults);
	}

	public save() {
		clearTimeout(this.timer);
		this.timer = undefined;
		writeFileSync(`${this.path}.tmp`, JSON.stringify(this.data, null, "\t"), { mode: this.mode });
		renameSync(`${this.path}.tmp`, this.path);
	}

	/** Save within a second: for changes that come in bursts. */
	public saveSoon() {
		this.timer ??= setTimeout(() => {
			try {
				this.save();
			} catch (err) {
				console.error(`Couldn't save ${this.path}: ${(<Error>err).message}`);
			}
		}, 1000);
	}
}
