import assert from "node:assert/strict";
import { test } from "node:test";

import { episodeNumber, videoPath } from "../src/lib/Attachment";
import { Limiter } from "../src/lib/Limiter";
import type { Creator } from "../src/lib/settings";
import { channelFor, joinTitles, stripPrefix } from "../src/lib/titles";
import { errorText, pickVariant } from "../src/lib/Video";

const released = new Date("2026-12-03T08:05:00Z");

test("file names follow Jellyfin's layout for shows", () => {
	assert.equal(episodeNumber(released), "12030805");
	assert.equal(
		videoPath({ channelTitle: "Example Tech", videoTitle: "Is it any good? - Part 1/2", releaseDate: released }),
		"/media/Example Tech/Season 2026/Example Tech - S2026E12030805 - Is it any good Part 1 2",
	);
});
test("long, empty and odd titles still give a usable file name", () => {
	const path = (videoTitle: string) => videoPath({ channelTitle: "Example Tech", videoTitle, releaseDate: released }).split("/").at(-1)!;
	assert.ok(Buffer.byteLength(`${path("é😀".repeat(200))}-thumb.jpeg`) <= 255);
	assert.ok(!path("é😀".repeat(200)).includes("\uFFFD"));
	assert.ok(path("???").endsWith(" - Untitled"));
	assert.ok(path("../../etc/passwd").startsWith("Example Tech - S2026"));
	// Jellyfin would treat these as extras of another video
	assert.ok(path("The big trailer").endsWith("(video)"));
	assert.ok(path("Our first-short").endsWith("(video)"));
	assert.ok(path("Keeping it short").endsWith("Keeping it short"));
});
test("a channel's name can't leave the media folder", () => {
	for (const channelTitle of ["..", "/", "../..", "a/../../b"]) {
		const path = videoPath({ channelTitle, videoTitle: "x", releaseDate: released });
		assert.ok(path.startsWith("/media/") && !path.split("/").includes(".."), path);
	}
});

test("titles", () => {
	assert.equal(stripPrefix("TL: New GPUs", "TechLinked"), "New GPUs");
	assert.equal(stripPrefix("Example Tech: The keyboard", "Example Tech"), "The keyboard");
	assert.equal(stripPrefix("The keyboard", "Example Tech"), "The keyboard");
	assert.equal(stripPrefix("TL: ", "TechLinked"), "TL:");
	assert.equal(joinTitles("The big build", "The big build"), "The big build");
	assert.equal(joinTitles("The big build", "Part 2"), "The big build - Part 2");
});

test("a post goes to the first channel it matches", () => {
	const channel = (title: string, match: Creator["channels"][number]["match"]) => ({ title, match, on: false, from: 0, scannedTo: 0, keepDays: 0, about: "" });
	const creator: Creator = {
		id: "c",
		title: "c",
		active: true,
		channels: [channel("The Show", { channelId: "one", titleIncludes: "- the show" }), channel("One", { channelId: "one" }), channel("Two", { channelId: "two" })],
	};
	const find = (title: string, id: string) => channelFor(creator, <Parameters<typeof channelFor>[1]>(<unknown>{ title, channel: { id } }))?.title;
	assert.equal(find("News - The Show Dec 3", "one"), "The Show");
	assert.equal(find("News", "one"), "One");
	assert.equal(find("News - The Show Dec 3", "two"), "Two");
	assert.equal(find("News", "three"), undefined);
});

test("quality: the best that isn't above the one asked for", () => {
	const variants = <Parameters<typeof pickVariant>[0]>(<unknown>["360p", "2160p", "720p", "1080p"].map((label) => ({ name: label, label, url: `/${label}`, hidden: false, enabled: true })));
	assert.equal(pickVariant(variants, "1080")?.label, "1080p");
	assert.equal(pickVariant(variants, "480")?.label, "360p");
	assert.equal(pickVariant(variants, "2160")?.label, "2160p");
	assert.equal(pickVariant(variants.slice(1), "360")?.label, "720p");
	assert.equal(pickVariant([], "360"), undefined);
});

test("signed addresses are left out of error messages", () => {
	assert.equal(errorText(new Error("https://cdn.example.com/a/b.mp4?token=secret said no")), "https://cdn.example.com said no");
});

test("the limiter lets two through, then waits", async () => {
	const limiter = new Limiter(2, 300);
	const { signal } = new AbortController();
	const start = Date.now();
	await limiter.next(signal);
	await limiter.next(signal);
	assert.ok(Date.now() - start < 150);
	await limiter.next(signal);
	assert.ok(Date.now() - start >= 295);

	const stopped = new AbortController();
	const waiting = limiter.next(stopped.signal).then(() => limiter.next(stopped.signal));
	stopped.abort();
	await assert.rejects(waiting);
});
