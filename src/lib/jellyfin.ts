import { readdir, readFile, writeFile } from "fs/promises";
import { htmlToText } from "html-to-text";
import { create } from "xmlbuilder2";

import { showFolder } from "./Attachment";
import { fileExists, makeFolder, own, xmlText } from "./files";
import { settings, type Channel, type Creator } from "./settings";
import { errorText, saveImage } from "./Video";

/**
 * What Jellyfin shows for the show itself: tvshow.nfo, a poster (the
 * channel's icon) and a backdrop (its cover). Files that are there already
 * are left alone, so you can put in your own.
 */
export const prepareShow = async (channelTitle: string, creator?: Creator, channel?: Channel) => {
	const folder = showFolder(channelTitle);
	await makeFolder(folder);

	const nfoPath = `${folder}/tvshow.nfo`;
	if (!(await fileExists(nfoPath))) {
		const nfo = create({ version: "1.0", encoding: "UTF-8", standalone: true }, {
			tvshow: {
				title: xmlText(channelTitle),
				plot: xmlText(htmlToText(channel?.about ?? "", { wordwrap: false })),
				studio: xmlText(creator?.title ?? channelTitle),
				...(channel?.match.channelId ? { uniqueid: { "@type": "floatplane", "@default": "true", "#": channel.match.channelId } } : {}),
				// No lockdata here: Jellyfin passes a show's lock on to every later
				// video, and then never reads that video's own description
			},
		}).end({ prettyPrint: true });
		await writeFile(nfoPath, nfo, "utf8");
		await own(nfoPath);
	} else {
		// Version 1.0.0 did lock its shows
		const nfo = await readFile(nfoPath, "utf8");
		const locked = /\s*<lockdata>true<\/lockdata>/;
		if (nfo.includes('type="floatplane"') && locked.test(nfo)) await writeFile(nfoPath, nfo.replace(locked, ""), "utf8");
	}

	const files = await readdir(folder);
	const pictures = { poster: channel?.icon ?? creator?.icon, backdrop: channel?.cover ?? creator?.cover };
	for (const [name, url] of Object.entries(pictures)) {
		if (url === undefined || files.some((file) => file.startsWith(`${name}.`))) continue;
		await saveImage(url, `${folder}/${name}`).catch((err) => console.error(`[${channelTitle}] No ${name}: ${errorText(err)}`));
	}
};

const jellyfin = async (method: "GET" | "POST", path: string) => {
	const { url, apiKey } = settings.jellyfin;
	const response = await fetch(url.replace(/\/+$/, "") + path, {
		method,
		headers: { Authorization: `MediaBrowser Token="${apiKey}"` },
		signal: AbortSignal.timeout(15_000),
	});
	if (response.status === 401 || response.status === 403) throw new Error("Jellyfin doesn't accept that API key");
	if (!response.ok) throw new Error(`Jellyfin answered ${response.status}`);
	return response;
};

export const jellyfinConfigured = () => settings.jellyfin.url !== "" && settings.jellyfin.apiKey !== "";

/** The Jellyfin server's name, to check that the address and key are right. */
export const jellyfinName = async () => {
	const info = <{ ServerName?: string; Version?: string }>await (await jellyfin("GET", "/System/Info")).json();
	return `${info.ServerName ?? "Jellyfin"}${info.Version ? ` (Jellyfin ${info.Version})` : ""}`;
};

const waitTime = Number(process.env.JELLYFIN_WAIT_MS ?? 60_000);

/**
 * Asking Jellyfin to look for new videos while it is already looking makes it
 * stop and start over, so wait for it to finish first.
 */
const refreshNow = async () => {
	const tasks = <{ Key: string; State: string }[]>await (await jellyfin("GET", "/ScheduledTasks")).json();
	if (tasks.some(({ Key, State }) => Key === "RefreshLibrary" && State !== "Idle")) return refreshLibraries(Math.min(waitTime, 20_000));
	await jellyfin("POST", "/Library/Refresh");
};

// One minute after the last video: a queue of twenty asks Jellyfin to look once, not twenty times
let timer: NodeJS.Timeout | undefined;
export const refreshLibraries = (wait = waitTime) => {
	if (!jellyfinConfigured()) return;
	clearTimeout(timer);
	timer = setTimeout(() => {
		refreshNow().catch((err) => console.error(`Jellyfin wasn't told about the new videos: ${errorText(err)}`));
	}, wait);
};
