import { config } from "./config";
import { JsonFile } from "./JsonFile";

export const qualities = ["360", "480", "720", "1080", "2160"] as const;
export type Quality = (typeof qualities)[number];

/** Which posts belong to a channel. A post goes to the first channel that matches. */
export type Match = {
	/** Floatplane's own channel */
	channelId?: string;
	/** Text the post's title contains (lower case) */
	titleIncludes?: string;
};

export type Channel = {
	title: string;
	match: Match;
	/** false (the default): nothing is downloaded from this channel */
	on: boolean;
	/** Download posts released after this time (ms) */
	from: number;
	/** Just turned on: get this many of the latest posts first (-1: all of them) */
	back?: number;
	/** Everything up to this time (ms) has been looked at */
	scannedTo: number;
	/** Delete videos released more than this many days ago (0: keep them) */
	keepDays: number;
	about: string;
	icon?: string;
	cover?: string;
};

export type Creator = {
	id: string;
	title: string;
	icon?: string;
	cover?: string;
	/** Still subscribed? */
	active: boolean;
	channels: Channel[];
};

export type Settings = {
	quality: Quality;
	/** Downloads at the same time */
	parallel: number;
	/** Mbit/s, 0 = as fast as possible */
	speedLimit: number;
	/** Stop downloading when less than this is free (GB) */
	keepFree: number;
	captions: boolean;
	/** "TL: ..." → "..." in a channel that already says so */
	stripPrefixes: boolean;
	/** Minutes between looking for new videos */
	checkEvery: number;
	paused: boolean;
	jellyfin: { url: string; apiKey: string };
	creators: Record<string, Creator>;
};

const file = new JsonFile<Settings>(`${config.dataDir}/settings.json`, {
	quality: "1080",
	parallel: 2,
	speedLimit: 0,
	keepFree: 20,
	captions: true,
	stripPrefixes: true,
	checkEvery: 15,
	paused: false,
	jellyfin: { url: "", apiKey: "" },
	creators: {},
});
export const settings = file.data;
export const saveSettings = () => file.save();

/**
 * Shows that Floatplane keeps inside bigger channels. Listed before
 * Floatplane's own channels, so they're matched first.
 */
export const extraChannels: Record<string, { title: string; match: Match }[]> = {
	// Linus Media Group
	"59f94c0bdd241b70349eb72b": [
		{ title: "TalkLinked", match: { titleIncludes: "talklinked" } },
		{ title: "TechLinked Shorts", match: { titleIncludes: "tl short: " } },
		{ title: "The WAN Show", match: { channelId: "63fe42c309e691e4e36de93d", titleIncludes: "- wan show" } },
		{ title: "LMG Livestream VODs", match: { titleIncludes: "livestream vod – " } },
	],
};

/** This channel attaches its captions as an extra "video". */
export const captionVideoChannel = "6413623f5b12cca228a28e78";
