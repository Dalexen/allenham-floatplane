import { readdir, rename, rmdir, unlink } from "fs/promises";
import { basename, dirname } from "path";
import sanitize from "sanitize-filename";
import { config } from "./config";
import { makeFolder, nll, nPad } from "./files";
import { JsonFile } from "./JsonFile";

export type AttachmentInfo = {
	partialBytes?: number;
	muxedBytes?: number;
	filePath: string;
	releaseDate: number;
	videoTitle: string;
	channelTitle: string;
	postId?: string;
	/** Chosen by hand: "keep for … days" doesn't delete it */
	picked?: boolean;
	finishedAt?: number;
};

export type AttachmentAttributes = {
	attachmentId: string;
	videoTitle: string;
	channelTitle: string;
	releaseDate: Date;
	postId?: string;
	picked?: boolean;
};

const db = new JsonFile<Record<string, AttachmentInfo>>(`${config.dataDir}/attachments.json`, {}, 0o600);

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
/** Shorten text to at most `max` bytes, without cutting a character in half. */
const cut = (text: string, max: number) => {
	const characters = Array.from(text);
	while (bytes(characters.join("")) > max) characters.pop();
	return characters.join("").trim();
};

/** Jellyfin treats files with these endings as extras, not episodes. */
const extrasEnding = /(?:[-._ ](?:trailer|sample)|[-._](?:scene|clip|interview|behindthescenes|deleted|deletedscene|featurette|short|extra|other|theme))$/i;

export const showFolder = (channelTitle: string) => `${config.mediaDir}/${sanitize(channelTitle).trim() || "Floatplane"}`;
/** Month, day, hour and minute: unique within a show's year, and in the order they came out. */
export const episodeNumber = (date: Date) => `${nPad(date.getMonth() + 1)}${nPad(date.getDate())}${nPad(date.getHours())}${nPad(date.getMinutes())}`;

/**
 * Where a video goes, without the ending. Jellyfin's layout for shows:
 *   Show/Season 2026/Show - S2026E12231830 - Title
 */
export const videoPath = ({ channelTitle, videoTitle, releaseDate }: Pick<AttachmentAttributes, "channelTitle" | "videoTitle" | "releaseDate">) => {
	const show = basename(showFolder(channelTitle));
	const start = `${show} - S${releaseDate.getFullYear()}E${episodeNumber(releaseDate)} - `;
	// File names can be 255 bytes; leave room for endings such as "-thumb.jpeg"
	let title = cut(sanitize(videoTitle.replace(/ - /g, " ").replace(/[\\/]/g, " ")), 215 - bytes(start)) || "Untitled";
	if (extrasEnding.test(title)) title += " (video)";
	return `${config.mediaDir}/${show}/Season ${releaseDate.getFullYear()}/${start}${title}`;
};

export class Attachment implements AttachmentAttributes {
	public readonly attachmentId: string;
	public readonly channelTitle: string;
	public readonly videoTitle: string;
	public readonly releaseDate: Date;

	public readonly filePath: string;
	public readonly folderPath: string;

	/** Jellyfin's picture for an episode, without the ending */
	public readonly artworkPath: string;
	public readonly nfoPath: string;
	public readonly partialPath: string;
	public readonly muxingPath: string;
	public readonly muxedPath: string;

	constructor({ attachmentId, channelTitle, videoTitle, releaseDate, postId, picked }: AttachmentAttributes) {
		this.attachmentId = attachmentId;
		this.channelTitle = channelTitle;
		this.releaseDate = releaseDate;
		this.videoTitle = videoTitle;

		this.filePath = videoPath(this);
		this.folderPath = dirname(this.filePath);

		this.artworkPath = `${this.filePath}-thumb`;
		this.nfoPath = `${this.filePath}.nfo`;
		// Jellyfin ignores files with these two endings, so it never sees half a video
		this.partialPath = `${this.filePath}.partial`;
		this.muxingPath = `${this.filePath}.muxing`;
		this.muxedPath = `${this.filePath}.mp4`;

		const info = (db.data[attachmentId] ??= {
			releaseDate: releaseDate.getTime(),
			filePath: this.filePath,
			videoTitle,
			channelTitle,
		});
		info.postId ??= postId;
		if (picked) info.picked = true;
		db.saveSoon();
	}

	/** If the video was saved under another name (its title changed), move it. */
	public async moveFromOldPath() {
		const info = this.attachmentInfo();
		if (info.filePath === this.filePath) return;
		const files = await Attachment.filesAt(info.filePath);
		if (files.length > 0) await makeFolder(this.folderPath);
		for (const file of files) await rename(file, `${this.filePath}${file.slice(info.filePath.length)}`);
		info.filePath = this.filePath;
		info.videoTitle = this.videoTitle;
		info.channelTitle = this.channelTitle;
		db.saveSoon();
	}

	public static all() {
		return Object.entries(db.data).map(([attachmentId, info]) => ({ attachmentId, ...info }));
	}
	public static get(attachmentId: string): AttachmentInfo | undefined {
		return db.data[attachmentId];
	}

	public attachmentInfo(): AttachmentInfo {
		return db.data[this.attachmentId];
	}
	public saveInfo(changes: Partial<AttachmentInfo>) {
		Object.assign(this.attachmentInfo(), changes);
		db.save();
	}

	/** Every file that belongs to the video at `filePath`: video, metadata, picture, captions. */
	private static async filesAt(filePath: string) {
		const folder = dirname(filePath);
		const name = basename(filePath);
		const files = await readdir(folder).catch(() => []);
		return files.filter((file) => file.startsWith(`${name}.`) || file.startsWith(`${name}-thumb.`)).map((file) => `${folder}/${file}`);
	}

	/** Delete a video and everything saved with it. Returns how many files that was. */
	public static async delete(attachmentId: string) {
		const info = db.data[attachmentId];
		if (info === undefined) return 0;
		const files = await this.filesAt(info.filePath);
		for (const file of files) await unlink(file);
		// The season's folder too, if that was the last one in it (rmdir only removes empty folders)
		await rmdir(dirname(info.filePath)).catch(nll);
		delete db.data[attachmentId];
		db.save();
		return files.length;
	}

	public async artworkFile() {
		const files = await Attachment.filesAt(this.filePath);
		return files.find((file) => file.startsWith(`${this.artworkPath}.`));
	}
}

