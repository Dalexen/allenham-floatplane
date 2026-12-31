import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { creatorId, startFake } from "./fake-floatplane";

// ============================================================================
// end-to-end.ts — runs the built app (app/server.js) against a pretend
// Floatplane and uses its pages the way a browser would: it reads each form
// from the page and sends it back. With JELLYFIN_IMAGE set it instead downloads
// a few videos, starts a real Jellyfin in Docker on that folder, and checks
// what Jellyfin shows.
// ============================================================================
const root = resolve("test-output/end-to-end");
rmSync(root, { recursive: true, force: true });
const data = `${root}/data`;
const media = `${root}/media`;
for (const folder of [data, media]) mkdirSync(folder, { recursive: true });

const base = "http://127.0.0.1:8101";
const password = "a-password-for-the-test";
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (what: string, check: () => unknown, seconds = 30) => {
	for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(200)) if (await check()) return;
	throw new Error(`Waited ${seconds} seconds for: ${what}\n${appLog.slice(-4000)}`);
};
let failures = 0;
/** One part of the test. If it fails the rest still runs, to show everything that's wrong in one go. */
const step = async (name: string, run: () => Promise<void>) => {
	const start = Date.now();
	try {
		await run();
		console.log(`ok   ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
		return true;
	} catch (err) {
		failures++;
		console.log(`FAIL ${name}\n${(<Error>err).stack}`);
		return false;
	}
};

// ---- the app ----
let appLog = "";
let app: ChildProcess | undefined;
const startApp = async (cert: string, url: string) => {
	app = spawn(process.execPath, ["app/server.js"], {
		env: {
			...process.env,
			WEB_PORT: "8101",
			DATA_DIR: data,
			MEDIA_DIR: media,
			FLOATPLANE_URL: url,
			FLOATPLANE_AUTH_URL: `${url}/realms/floatplane`,
			DELIVERY_WINDOW_MS: "200",
			JELLYFIN_WAIT_MS: "500",
			NODE_EXTRA_CA_CERTS: cert,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [app.stdout!, app.stderr!]) stream.on("data", (text) => (appLog += text));
	await until("the app to start", () => fetch(`${base}/health`).then(({ ok }) => ok, () => false));
};
const stopApp = async () => {
	const ended = new Promise((done) => app!.once("exit", done));
	app!.kill("SIGTERM");
	await ended;
};

// ---- a small browser ----
const cookies = new Map<string, string>();
const request = async (path: string, init: RequestInit = {}): Promise<{ status: number; path: string; html: string }> => {
	const response = await fetch(base + path, { ...init, redirect: "manual", headers: { ...init.headers, cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") } });
	for (const cookie of response.headers.getSetCookie()) {
		const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
		cookies.set(name, value);
	}
	const location = response.headers.get("location");
	if (location !== null) return request(location);
	return { status: response.status, path, html: await response.text() };
};
const unescape = (text: string) => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&middot;/g, "·").replace(/&amp;/g, "&");
const attribute = (tag: string, name: string) => {
	const found = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
	return found ? unescape(found[1]) : undefined;
};
/** Send a form from a page, as it stands there, with these changes (undefined: leave that field out). */
const submit = async (page: string, action: string, changes: Record<string, string | string[] | undefined> = {}) => {
	const { html } = await request(page);
	const form = [...html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map(([text]) => text).find((text) => attribute(/^<form[^>]*>/.exec(text)![0], "action") === action);
	assert.ok(form, `${page} has a form for ${action}`);
	const fields = new URLSearchParams();
	for (const [tag] of form.matchAll(/<input\b[^>]*>/g)) {
		const name = attribute(tag, "name");
		if (name === undefined || (attribute(tag, "type") === "checkbox" && !/\schecked/.test(tag))) continue;
		fields.append(name, attribute(tag, "value") ?? "");
	}
	for (const [, tag, options] of form.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select>/g)) {
		const all = [...options.matchAll(/<option\b[^>]*>/g)].map(([option]) => option);
		fields.append(attribute(tag, "name")!, attribute(all.find((option) => /\sselected/.test(option)) ?? all[0], "value")!);
	}
	for (const [name, value] of Object.entries(changes)) {
		fields.delete(name);
		for (const one of value === undefined ? [] : [value].flat()) fields.append(name, one);
	}
	return request(action, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: fields.toString() });
};
const connected = async () => (<{ connected: boolean }>await (await fetch(`${base}/health`)).json()).connected;
const text = (html: string) => unescape(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
const list = async () => text((await request("/list")).html);
const says = async (page: string | { html: string }, expected: string | RegExp) => {
	const shown = text(typeof page === "string" ? (await request(page)).html : page.html);
	assert.match(shown, typeof expected === "string" ? new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : expected);
};
/** Where a channel's row is on the Channels page */
const channelIndex = async (title: string) => {
	const { html } = await request("/channels");
	const row = [...html.matchAll(/name="on_(\d+)" value="1"( checked)?> <b>([^<]*)<\/b>/g)].find(([, , , name]) => unescape(name) === title);
	assert.ok(row, `${title} is on the Channels page`);
	return { index: row[1], on: row[2] !== undefined };
};

const files = (folder = media): string[] =>
	readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(`${folder}/${entry.name}`) : [`${folder}/${entry.name}`.slice(media.length + 1)]));
const videos = () => files().filter((file) => file.endsWith(".mp4"));
const height = (file: string) => Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", `${media}/${file}`]).toString());

const main = async () => {
	const fake = await startFake(9443, `${root}/fake`);
	await startApp(fake.cert, fake.url);
	let tech = "";
	let removed = "";

	await step("without a sign-in there is nothing to see", async () => {
		for (const page of ["/", "/list", "/channels", "/browse", "/settings", "/activity", "/updates"]) {
			const { path, html } = await request(page);
			assert.match(path, /^\/(welcome|login)/, page);
			assert.doesNotMatch(html, /Connect Floatplane/);
		}
		cookies.clear();
		assert.equal((await fetch(`${base}/pause`, { method: "POST", redirect: "manual" })).status, 303);
	});

	await step("first use: an admin password", async () => {
		await submit("/welcome", "/welcome", { how: "own", password, confirm: password });
		await request("/welcome");
		await says("/", "Connect your Floatplane account");
		assert.equal(fake.requests.length, 0, "Floatplane isn't contacted before someone connects it");
		const forged = await request("/pause", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "csrf=wrong" });
		assert.equal(forged.status, 403);
	});

	const signedIn = await step("connect Floatplane with a code", async () => {
		await submit("/", "/connect");
		await says("/", "ABCD-EFG1");
		assert.equal((await request("/list")).status, 200);
		await submit("/", "/connect/cancel");
		await says("/", "Connect your Floatplane account");
		await submit("/", "/connect");
		await says("/", "ABCD-EFG2");
		fake.codes.set("ABCD-EFG2", true);
		await until("the sign-in", connected, 10);
		// The code from before, approved late, changes nothing
		fake.codes.set("ABCD-EFG1", true);
		await until("the old code to be used", () => fake.codes.get("ABCD-EFG1") === false, 10);
		await wait(500);
		await says("/settings", "Connected as example-user");
		assert.equal(statSync(`${data}/auth.json`).mode & 0o777, 0o600);
		assert.doesNotMatch(readFileSync(`${data}/auth.json`, "utf8"), /unused/);
	});
	if (!signedIn) return; // the rest needs it
	if (process.env.JELLYFIN_IMAGE) {
		await step(`${process.env.JELLYFIN_IMAGE} shows the videos with their titles, dates and pictures`, async () => {
		await submit("/", "/add", { link: ["main30", "two", "extra1", "show1", "other1"].map((id) => `https://www.floatplane.com/post/${id}`).join(" ") });
		await until("six videos", () => videos().length === 6);
		await checkJellyfin(process.env.JELLYFIN_IMAGE!);
		});
		await stopApp();
		fake.close();
		return;
	}

	await step("nothing is downloaded until it's chosen", async () => {
		await says("/channels", "The WAN Show");
		await says("/channels", "Example Tech (Another Creator)");
		assert.ok((await channelIndex("Example Tech")).on === false);
		await submit("/channels", `/channels/${creatorId}`);
		await wait(3000);
		await says("/", "Nothing in the queue");
		assert.deepEqual([fake.deliveries, videos()], [[], []]);
	});

	await step("browse, search and pages", async () => {
		await says("/browse", "Something happened - WAN Show December 18");
		await says("/browse", "Not in your plan");
		await says("/browse", "Page 1 Older");
		await says(`/browse?creator=${creatorId}&channel=${(await channelIndex("Example Tech")).index}&page=2`, /Video number 4\d.* Page 3 (?!Older)/);
		await says("/browse?q=bumpy", "A bumpy download");
		const show = await request(`/browse?creator=${creatorId}&channel=${(await channelIndex("The WAN Show")).index}`);
		await says(show, "Something happened");
		assert.doesNotMatch(show.html, /behind/);
	});

	await step("choose one video", async () => {
		await says(await submit("/browse", "/pick", { one: "main30" }).catch(() => submit("/browse", "/pick", { one: "main30", post: undefined })), "Added 1 video to the queue");
		await until("the video", async () => /On the server · 1 video/.test(await list()));
		const [first] = videos();
		assert.match(first, /^Example Tech\/Season \d{4}\/Example Tech - S\d{4}E\d{8} - Video number 30\.mp4$/);
		assert.equal(height(first), 1080);
		const nfo = readFileSync(`${media}/${first.replace(/mp4$/, "nfo")}`, "utf8");
		assert.match(nfo, /<title>Video number 30<\/title>[\s\S]*<plot>About Example Tech: Video number 30\s+A second line; with = signs # and such\.<\/plot>[\s\S]*<lockdata>true<\/lockdata>/);
		assert.deepEqual(
			files().filter((file) => file.startsWith(first.slice(0, -4))).map((file) => file.slice(first.length - 4)).sort(),
			["-thumb.jpg", ".en.vtt", ".mp4", ".nfo"],
		);
		for (const file of ["tvshow.nfo", "poster.jpg", "backdrop.jpg"]) assert.ok(existsSync(`${media}/Example Tech/${file}`), file);
		assert.doesNotMatch(readFileSync(`${media}/Example Tech/tvshow.nfo`, "utf8"), /lockdata/, "a locked show would leave later videos bare");
		assert.match(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format_tags=description", "-of", "csv=p=0", `${media}/${first}`]).toString(), /with = signs # and such/);
		await says(await submit("/", "/add", { link: `https://www.floatplane.com/post/main30` }), "already on the server");
		await says(await submit("/", "/add", { link: "https://example.com/post/main30" }), "isn’t the address of a Floatplane post");
		await says(await submit("/", "/add", { link: "https://www.floatplane.com/post/nothing" }), "no post with that address");
		await says(await submit("/", "/add", { link: "https://www.floatplane.com/post/locked" }), "no video this account can download");
		await says(await submit("/", "/add", { link: "https://www.floatplane.com/post/processing" }), "still being processed");
	});

	await step("a post with two videos, special characters, and a lower quality", async () => {
		await submit("/settings", "/settings", { quality: "480" });
		await submit("/", "/add", { link: "https://www.floatplane.com/post/two/ https://www.floatplane.com/post/extra1" });
		await until("three more videos", () => videos().length === 4);
		const parts = videos().filter((file) => file.startsWith("Example Projects/"));
		assert.match(parts.sort()[0], /E\d{4}1200 - The big build Part 1\.mp4$/);
		assert.match(parts[1], /E\d{4}1201 - The big build Part 2\.mp4$/);
		assert.equal(height(parts[0]), 360);
		assert.match(readFileSync(`${media}/${files().find((file) => /A look.*nfo$/.test(file))}`, "utf8"), /<title>A look &lt;behind&gt; the scenes &amp; more<\/title>/);
	});

	await step("a download that stops half-way is tried again", async () => {
		await submit("/", "/add", { link: "https://www.floatplane.com/post/broken" });
		await until("the failure", async () => /A bumpy download .*Downloading: .*tries again at/.test(await list()));
		assert.doesNotMatch(await list(), /secret/);
		assert.equal(videos().length, 4);
		await submit("/list", "/job/video-broken/next");
		await until("the second try", () => videos().length === 5);
	});

	await step("turn on channels: the latest three, and only new ones", async () => {
		tech = (await channelIndex("Example Tech")).index;
		const wan = (await channelIndex("The WAN Show")).index;
		await submit("/channels", `/channels/${creatorId}`, { [`on_${tech}`]: "1", [`back_${tech}`]: "3", [`on_${wan}`]: "1" });
		await until("three videos", () => videos().length === 8);
		await until("the round to end", async () => /Looked for new videos/.test(await list()));
		fake.publish("fresh", "TL: Fresh from today");
		fake.publish("fresh-show", "Big news - WAN Show December 23", "63fe42c309e691e4e36de93d");
		fake.publish("fresh-off", "Nobody asked for this one", "c-shorts");
		await submit("/", "/check");
		await until("the new ones", () => videos().length === 10);
		await wait(1500);
		assert.equal(videos().length, 10);
		assert.ok(videos().some((file) => /^Example Tech\/.* - Fresh from today\.mp4$/.test(file)));
		assert.ok(videos().some((file) => /^The WAN Show\/.* - Big news WAN Show December 23\.mp4$/.test(file)));
		assert.ok((await channelIndex("Example Tech")).on);
	});

	await step("everything older, with a pause, a restart, and the channel turned off again", async () => {
		await submit("/", "/pause");
		await submit("/channels", `/channels/${creatorId}`, { [`back_${tech}`]: "-1" });
		await until("the rest of the channel in the queue", async () => /41 waiting/.test(await list()));
		await stopApp();
		await startApp(fake.cert, fake.url);
		await until("the sign-in after a restart", async () => connected());
		await says("/", "Paused.");
		await says("/", "41 waiting");
		const { html } = await request("/list");
		const [, firstWaiting] = /action="\/job\/([^/"]+)\/remove"/.exec(html)!;
		await submit("/list", `/job/${firstWaiting}/remove`);
		removed = firstWaiting.replace("video-main", "");
		await says("/", "40 waiting");
		await submit("/channels", `/channels/${creatorId}`, { [`on_${tech}`]: undefined });
		await says("/", "Nothing in the queue");
		await submit("/", "/resume");
		await wait(1500);
		assert.equal(videos().length, 10);
	});

	await step("delete after a while, except what was chosen by hand", async () => {
		await submit("/channels", `/channels/${creatorId}`, { [`on_${tech}`]: "1", [`keep_${tech}`]: "30" });
		await submit("/", "/add", { link: "https://www.floatplane.com/post/main40" });
		await until("the one chosen by hand", () => videos().length === 11);
		await submit("/channels", `/channels/${creatorId}`, { [`keep_${tech}`]: "7", [`back_${tech}`]: "25" });
		// The last week's, without the one removed by hand before, plus the two chosen by hand
		const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
		const expected = fake.posts.filter(({ id, channel, released }) => channel === "c-main" && id !== `main${removed}` && (released.getTime() > weekAgo || id === "main30" || id === "main40")).length;
		const kept = () => videos().filter((file) => file.startsWith("Example Tech/"));
		await until("the last week", () => kept().length === expected);
		await wait(1500);
		assert.equal(kept().length, expected);
		assert.ok(kept().some((file) => file.includes("number 30")) && kept().some((file) => file.includes("number 40")));
		const [, someVideo] = /action="\/video\/([^/"]+)\/delete"/.exec((await request("/list")).html)!;
		const before = files().length;
		await submit("/list", `/video/${someVideo}/delete`);
		assert.equal(before - files().length, 4);
		assert.ok(!files().some((file) => /\.(partial|muxing|ffmeta)$/.test(file)));
	});

	await step("the sign-in was renewed properly, and stayed with Floatplane", async () => {
		assert.equal(fake.badRefreshes, 0);
		assert.equal(fake.leaks, 0);
		assert.equal(fake.agents.size, 1);
	});

	await step("Floatplane signs the server out", async () => {
		fake.revoked = true;
		await submit("/", "/check");
		await until("the notice", async () => /signed this server out/.test(text((await request("/")).html)));
		assert.doesNotMatch(readFileSync(`${data}/auth.json`, "utf8"), /access_token/);
	});

	await step("sign out", async () => {
		await submit("/", "/logout");
		assert.match((await request("/")).path, /^\/login/);
		await stopApp();
	});
	fake.close();
};

// ---- a real Jellyfin ----
const checkJellyfin = async (image: string) => {
	const jellyfin = "http://127.0.0.1:8096";
	const docker = (...args: string[]) => execFileSync("docker", args).toString();
	docker("run", "-d", "--name", "test-jellyfin", "-p", "8096:8096", "-e", "TZ=UTC", "-v", `${media}:/media:ro`, image);
	try {
		let token = "";
		const call = async (method: string, path: string, body?: unknown) => {
			const response = await fetch(jellyfin + path, {
				method,
				headers: { "content-type": "application/json", authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1"${token ? `, Token="${token}"` : ""}` },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const answer = await response.text();
			assert.ok(response.ok, `${method} ${path}: ${response.status} ${answer.slice(0, 200)}`);
			return answer ? JSON.parse(answer) : undefined;
		};
		await until("Jellyfin to start", () => call("GET", "/Startup/Configuration").then(() => true, () => false), 180);
		await call("POST", "/Startup/Configuration", { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" });
		await call("GET", "/Startup/User");
		await call("POST", "/Startup/User", { Name: "test", Password: password });
		await call("POST", "/Startup/Complete");
		token = (await call("POST", "/Users/AuthenticateByName", { Username: "test", Pw: password })).AccessToken;
		await call("POST", "/Library/VirtualFolders?name=Floatplane&collectionType=tvshows&paths=%2Fmedia&refreshLibrary=true", { LibraryOptions: { TypeOptions: ["Series", "Season", "Episode"].map((Type) => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } });

		type Item = { Name: string; SeriesName?: string; Type: string; Path?: string; IndexNumber?: number; ParentIndexNumber?: number; ProductionYear?: number; PremiereDate?: string; Overview?: string; ImageTags?: Record<string, string>; BackdropImageTags?: string[] };
		const items = async (): Promise<Item[]> => (await call("GET", "/Items?recursive=true&includeItemTypes=Series,Season,Episode&fields=Path,Overview")).Items;
		const count = videos().length;
		await until("Jellyfin to look through the folder", async () => (await items()).filter(({ Type, Overview }) => Type === "Episode" && Overview).length === count, 120);

		const found = await items();
		console.log(found.map(({ Type, SeriesName, ParentIndexNumber, IndexNumber, Name }) => `    ${[Type, SeriesName, ParentIndexNumber, IndexNumber, Name].filter((part) => part !== undefined).join(" | ")}`).join("\n"));
		const shows = found.filter(({ Type }) => Type === "Series");
		assert.deepEqual(shows.map(({ Name }) => Name).sort(), readdirSync(media).sort());
		for (const { Name, Overview, ImageTags, BackdropImageTags } of shows) {
			assert.ok(ImageTags?.Primary && BackdropImageTags?.length, `${Name} has its pictures`);
			assert.equal(Overview, Name === "The WAN Show" ? undefined : `All about ${Name.replace(" (Another Creator)", "")}`);
		}
		const episode = found.find(({ Name }) => Name === "Video number 30");
		assert.ok(episode, "the title comes from the metadata, not the file name");
		assert.equal(episode.SeriesName, "Example Tech");
		assert.equal(episode.ParentIndexNumber, Number(episode.PremiereDate!.slice(0, 4)));
		assert.equal(episode.IndexNumber, Number(`${episode.PremiereDate!.slice(5, 7)}${episode.PremiereDate!.slice(8, 10)}1200`));
		assert.ok(episode.ImageTags?.Primary);
		assert.ok(found.some(({ Name }) => Name === "A look <behind> the scenes & more"));
		assert.ok(found.some(({ Name }) => Name === "The big build - Part 2"));

		await call("POST", "/Auth/Keys?app=Floatplane");
		const [{ AccessToken }] = (await call("GET", "/Auth/Keys")).Items;
		await says(await submit("/settings", "/jellyfin", { url: jellyfin, apiKey: "wrong" }), "doesn't accept that API key");
		await says(await submit("/settings", "/jellyfin", { url: `${jellyfin}/`, apiKey: AccessToken }), "Connected to");
		assert.doesNotMatch((await request("/settings")).html, new RegExp(AccessToken));

		// A video that comes later, in a season Jellyfin knows already
		await submit("/", "/add", { link: "https://www.floatplane.com/post/main29" });
		await until("Jellyfin to show the later video with its details", async () => (await items()).some(({ Name, Overview }) => Name === "Video number 29" && Overview), 60);
	} catch (err) {
		console.error(docker("logs", "--tail", "60", "test-jellyfin"));
		throw err;
	} finally {
		docker("rm", "-f", "test-jellyfin");
	}
};

main().then(
	() => {
		console.log(failures === 0 ? "Everything works." : `${failures} failed.\n\n---- the app's log ----\n${appLog.slice(-6000)}`);
		app?.kill();
		process.exit(failures === 0 ? 0 : 1);
	},
	(err) => {
		console.error(err);
		app?.kill();
		process.exit(1);
	},
);
