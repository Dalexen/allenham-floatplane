import { execFile } from "child_process";
import { createWriteStream } from "fs";
import { rename, unlink, utimes, writeFile } from "fs/promises";
import { htmlToText } from "html-to-text";
import { extension } from "mime-types";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { ThrottleGroup, type ThrottleOptions } from "stream-throttle";
import { create } from "xmlbuilder2";

import type { DeliveryResponse } from "floatplane/cdn";

import { Attachment, episodeNumber, type AttachmentAttributes } from "./Attachment";
import { config } from "./config";
import { fileBytes, fileExists, makeFolder, nll, nPad, own, xmlText } from "./files";
import { fApi } from "./floatplane";
import { Limiter } from "./Limiter";
import { settings } from "./settings";

enum VideoState {
	Missing,
	Partial,
	Muxed,
}
export type VideoInfo = AttachmentAttributes & {
	postId: string;
	description: string;
	artworkUrl?: string;
	creatorTitle: string;
	/** Seconds */
	duration?: number;
};

export type Progress = {
	/** What it's doing, in a few words */
	step: string;
	/** Bytes so far, and in all (0: not known yet) */
	bytes: number;
	total: number;
};

const byteToMbits = 131072;

/** An error's text, without the long signed addresses that can be in it. */
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/(https?:\/\/[^\s/?#"')]+)[^\s"')]*/g, "$1");

/** Say what was being done when it went wrong. Keeps the original error as the cause. */
const withContext = (context: string) => (err: unknown) => {
	throw new Error(`${context}: ${errorText(err)}`, { cause: err });
};

type Group = DeliveryResponse["groups"][number];
type Variant = Group["variants"][number];

/** A variant's height in lines: "1080p" → 1080 */
const heightOf = ({ label, name }: Variant) => {
	const text = `${label} ${name}`;
	if (/\b4k\b/i.test(text)) return 2160;
	return Number(/(\d{3,4})(?:p|\b)/.exec(text)?.[1] ?? 0);
};

/** The best quality that isn't above the one asked for, or else the lowest there is. */
export const pickVariant = (variants: Variant[], quality: string): Variant | undefined => {
	const usable = variants
		.filter(({ url, hidden, enabled }) => url !== "" && !hidden && enabled !== false)
		.sort((a, b) => heightOf(b) - heightOf(a) || (b.order ?? 0) - (a.order ?? 0));
	return usable.find((variant) => heightOf(variant) <= Number(quality)) ?? usable.at(-1);
};

export class Video extends Attachment {
	public static readonly State = VideoState;

	// Floatplane allows about two of these requests a minute
	private static readonly Deliveries = new Limiter(2, config.deliveryWindowMs);

	private static throttle?: { speedLimit: number; group: ThrottleGroup };
	/** One speed limit shared by all downloads. */
	private static throttleGroup() {
		const { speedLimit } = settings;
		if (speedLimit <= 0) return undefined;
		if (this.throttle?.speedLimit !== speedLimit) this.throttle = { speedLimit, group: new ThrottleGroup({ rate: speedLimit * byteToMbits }) };
		return this.throttle.group;
	}

	constructor(
		private readonly info: VideoInfo,
		private readonly signal: AbortSignal,
		private readonly onProgress: (progress: Partial<Progress>) => void,
	) {
		super(info);
	}

	/** Download the video and what Jellyfin shows with it. */
	public async download() {
		await makeFolder(this.folderPath);
		await this.moveFromOldPath();

		const state = await this.getState();
		// The metadata first: Jellyfin looks for it the moment the video appears
		await this.saveNfo().catch(withContext("Saving the metadata"));
		// Without its picture or captions a video is still worth having
		await this.downloadArtwork().catch((err) => console.error(`[${this.videoTitle}] No picture: ${errorText(err)}`));
		if (settings.captions) await this.downloadCaptions().catch((err) => console.error(`[${this.videoTitle}] No captions: ${errorText(err)}`));
		this.signal.throwIfAborted();
		if (state === VideoState.Muxed) return;

		if (state === VideoState.Missing) await this.fetchVideo().catch(withContext("Downloading"));
		this.onProgress({ step: "Finishing" });
		await this.mux().catch(withContext("Finishing the file"));
	}

	public async getState() {
		const info = this.attachmentInfo();
		if (info.muxedBytes !== undefined && info.muxedBytes === (await fileBytes(this.muxedPath))) return VideoState.Muxed;
		if (info.partialBytes !== undefined && info.partialBytes === (await fileBytes(this.partialPath))) return VideoState.Partial;
		return VideoState.Missing;
	}

	/** Remove what a stopped download left behind. A finished video is kept. */
	public async cleanUp() {
		if ((await this.getState()) !== VideoState.Muxed) await Attachment.delete(this.attachmentId);
	}

	public async saveNfo() {
		if (await fileExists(this.nfoPath)) return;
		const { releaseDate, info } = this;
		const date = `${releaseDate.getFullYear()}-${nPad(releaseDate.getMonth() + 1)}-${nPad(releaseDate.getDate())}`;
		const nfo = create({ version: "1.0", encoding: "UTF-8", standalone: true }, {
			episodedetails: {
				title: xmlText(this.videoTitle),
				showtitle: xmlText(this.channelTitle),
				season: releaseDate.getFullYear(),
				episode: Number(episodeNumber(releaseDate)),
				plot: xmlText(htmlToText(info.description, { wordwrap: false })),
				aired: date,
				...(info.duration ? { runtime: Math.max(1, Math.round(info.duration / 60)) } : {}),
				studio: xmlText(info.creatorTitle),
				uniqueid: { "@type": "floatplane", "@default": "true", "#": this.attachmentId },
				// Jellyfin: use this as it is, don't look the title up online
				lockdata: "true",
			},
		}).end({ prettyPrint: true });
		await writeFile(this.nfoPath, nfo, "utf8");
		await own(this.nfoPath);
	}

	public async downloadArtwork() {
		if (!this.info.artworkUrl || (await this.artworkFile())) return;
		await saveImage(this.info.artworkUrl, this.artworkPath, this.signal);
	}

	private async downloadCaptions() {
		const { textTracks } = await fApi.content.video(this.attachmentId);
		for (const { src, kind, language, processing } of textTracks ?? []) {
			if (!/^captions?$|^subtitles?$/i.test(kind) || processing || !src) continue;
			const path = `${this.filePath}${/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(language ?? "") ? `.${language}` : ""}.vtt`;
			if (await fileExists(path)) continue;
			const response = await fetch(src, { signal: this.signal });
			if (!response.ok) throw new Error(`the captions server answered ${response.status}`);
			await writeFile(path, await response.text(), "utf8");
			await own(path);
		}
	}

	private async getDownloadUrl() {
		this.onProgress({ step: "Waiting for Floatplane", bytes: 0, total: 0 });
		await Video.Deliveries.next(this.signal);
		// The first group is the video; there has never been a second
		const group = (await fApi.cdn.delivery("download", this.attachmentId)).groups?.[0];
		if (group === undefined) throw new Error("Floatplane offers no download for this video");

		const variant = pickVariant(group.variants, settings.quality);
		if (variant === undefined) throw new Error("Floatplane offers no quality to download for this video");
		if (/^https?:\/\//i.test(variant.url)) return variant.url;

		const origins = variant.origins ?? group.origins ?? [];
		if (origins.length === 0) throw new Error("Floatplane gave no server to download this video from");
		return `${origins[Math.floor(Math.random() * origins.length)].url}${variant.url}`;
	}

	private async fetchVideo() {
		const url = await this.getDownloadUrl();
		this.onProgress({ step: "Starting" });
		// Give up on a connection that goes quiet; the queue tries again later
		const request = fApi.got.stream(url, { timeout: { connect: 30_000, socket: 90_000 }, retry: { limit: 0 } });

		let received = 0;
		request.on("downloadProgress", ({ transferred, total }) => {
			received = transferred;
			this.onProgress({ step: "Downloading", bytes: transferred, total: total ?? 0 });
		});

		let written = 0;
		const count = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				written += chunk.length;
				done(null, chunk);
			},
		});
		const throttle = Video.throttleGroup()?.throttle(<ThrottleOptions>{});
		const file = createWriteStream(this.partialPath);
		// pipeline: waits until the last byte is on the disk, and stops every part if one fails
		if (throttle) await pipeline(request, throttle, count, file, { signal: this.signal });
		else await pipeline(request, count, file, { signal: this.signal });

		const expected = Number(request.response?.headers["content-length"] ?? received);
		if (written === 0 || (expected > 0 && written !== expected)) throw new Error(`the download stopped early (${written} of ${expected} bytes)`);
		await own(this.partialPath);
		this.saveInfo({ partialBytes: written });
	}

	/** Put the video in an .mp4 with its title and date, ready to stream from the first byte. */
	private async mux() {
		const { releaseDate } = this;
		const description = htmlToText(this.info.description, { wordwrap: false });
		const metadata = {
			title: this.videoTitle,
			artist: this.info.creatorTitle,
			show: this.channelTitle,
			date: `${releaseDate.getFullYear()}${nPad(releaseDate.getMonth() + 1)}${nPad(releaseDate.getDate())}`,
			description,
			synopsis: description,
		};
		const metadataPath = `${this.filePath}.ffmeta`;
		try {
			const lines = Object.entries(metadata).map(([key, value]) => `${key}=${value.replace(/[=;#\\\n]/g, "\\$&")}`);
			await writeFile(metadataPath, `;FFMETADATA1\n${lines.join("\n")}\n`);
			await new Promise<void>((resolve, reject) => {
				// prettier-ignore
				const args = [
					"-nostdin", "-y", "-loglevel", "error",
					"-i", this.partialPath,
					"-i", metadataPath,
					"-map", "0:V", "-map", "0:a?",
					"-map_metadata", "1",
					"-c", "copy",
					"-movflags", "+faststart",
					"-f", "mp4", this.muxingPath,
				];
				execFile(config.ffmpeg, args, { signal: this.signal, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
					if (err === null) return resolve();
					if (err.name === "AbortError") return reject(err);
					reject(new Error(stderr.trim().split("\n").slice(-3).join(" ") || err.message));
				});
			});
			await own(this.muxingPath);
			await utimes(this.muxingPath, new Date(), releaseDate);
			// Only now does it get the name Jellyfin looks for
			await rename(this.muxingPath, this.muxedPath);
			await unlink(this.partialPath).catch(nll);
			this.saveInfo({ muxedBytes: await fileBytes(this.muxedPath), partialBytes: undefined, finishedAt: Date.now() });
		} finally {
			await unlink(metadataPath).catch(nll);
			await unlink(this.muxingPath).catch(nll);
		}
	}
}

/** Save a picture as `path` plus the right ending. */
export const saveImage = async (url: string, path: string, signal?: AbortSignal) => {
	const response = await fApi.got(url, { responseType: "buffer", headers: { accept: "image/*" }, signal: signal ?? AbortSignal.timeout(60_000) });
	const type = response.headers["content-type"]?.split(";")[0] ?? "";
	if (!type.startsWith("image/")) throw new Error(`that isn't a picture (${type || "no type"})`);
	const file = `${path}.${extension(type) || "jpg"}`;
	await writeFile(file, new Uint8Array(response.body));
	await own(file);
};
