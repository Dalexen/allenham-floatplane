import { constants } from "fs";
import { access, chown, mkdir, stat } from "fs/promises";
import { config } from "./config";

export const nll = () => {};

export const nPad = (n: number, length = 2) => n.toString().padStart(length, "0");

export const fileExists = (path: string) =>
	access(path, constants.F_OK).then(
		() => true,
		() => false,
	);

/** A file's size, or -1 if it isn't there. */
export const fileBytes = (path: string) =>
	stat(path).then(
		({ size }) => size,
		() => -1,
	);

/** Give a new file or folder to Jellyfin's user, if one was set. */
export const own = async (path: string) => {
	if (process.getuid?.() !== 0 || config.uid === undefined) return;
	await chown(path, config.uid, config.gid ?? config.uid).catch(nll);
};

/** Make a folder (and the ones above it) inside the media folder. */
export const makeFolder = async (path: string) => {
	const first = await mkdir(path, { recursive: true });
	if (first === undefined) return;
	// Every folder that was just made: from `first` down to `path`
	for (let folder = path; folder.length >= first.length; folder = folder.slice(0, folder.lastIndexOf("/"))) await own(folder);
};

/** Text that is safe inside an XML file: without the control characters XML doesn't allow. */
// eslint-disable-next-line no-control-regex
export const xmlText = (text: string) => text.replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
