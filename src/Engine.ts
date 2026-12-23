import { statfs } from "fs/promises";

import { Attachment } from "./lib/Attachment";
import { config } from "./lib/config";
import { fileBytes, nll } from "./lib/files";
import { creatorInfo, fApi, forgetToken, hasToken, newLogin, type BlogPost } from "./lib/floatplane";
import { jellyfinConfigured, jellyfinName, prepareShow, refreshLibraries } from "./lib/jellyfin";
import { JsonFile } from "./lib/JsonFile";
import { captionVideoChannel, extraChannels, qualities, saveSettings, settings, type Channel, type Creator, type Match, type Settings } from "./lib/settings";
import { channelFor, joinTitles, stripPrefix } from "./lib/titles";
import { errorText, Video, type Progress, type VideoInfo } from "./lib/Video";

const day = 24 * 60 * 60 * 1000;
/** Look this far back each time, for posts whose video was still being processed. */
const overlap = 3 * day;
/** Wait before trying a failed download again (ms); after the last one it stays failed. */
const retryAfter = [2 * 60_000, 15 * 60_000, 2 * 60 * 60_000];

type Job = {
	/** The video's (attachment) id */
	id: string;
	info: Omit<VideoInfo, "releaseDate"> & { releaseDate: number };
	/** Chosen by hand: goes before the ones from channels */
	picked: boolean;
	state: "waiting" | "active" | "failed";
	added: number;
	tries: number;
	retryAt?: number;
	error?: string;
};

type Live = Progress & { controller: AbortController; removed: boolean; speed: number; lastBytes: number; lastAt: number };

type Login =
	| { state: "off"; error?: string }
	| { state: "starting" }
	| { state: "waiting"; url: string; code: string; expires: number }
	| { state: "unreachable"; error: string }
	| { state: "on"; username: string };

/** Something the person can put right: shown to them as it is. */
export class UserError extends Error {}

/** The status Floatplane itself (not one of its download servers) answered with. */
const statusOf = (err: unknown): number | undefined => {
	for (let e = err; e instanceof Error; e = e.cause) {
		const response = (<{ response?: { statusCode?: number; url?: string } }>e).response;
		if (response?.url?.startsWith(config.floatplaneUrl)) return response.statusCode;
	}
	return undefined;
};
/** Floatplane no longer accepts this server's sign-in. */
const signedOut = (err: unknown) => {
	if (statusOf(err) === 401) return true;
	for (let e = err; e instanceof Error; e = e.cause) if ((<{ error?: string }>e).error === "invalid_grant" || e.message === "Not signed in to Floatplane") return true;
	return false;
};

const smallImage = (image: BlogPost["thumbnail"]) => {
	if (!image) return undefined;
	const sizes = [...(image.childImages ?? [])].sort((a, b) => a.width - b.width);
	return (sizes.find(({ width }) => width >= 300) ?? image).path;
};

export class Engine {
	public login: Login = { state: "off" };
	private attempt = 0;

	private readonly queue = new JsonFile<{ jobs: Job[]; seen: Record<string, 1> }>(`${config.dataDir}/queue.json`, { jobs: [], seen: {} });
	private readonly log = new JsonFile<{ events: { at: number; text: string }[] }>(`${config.dataDir}/log.json`, { events: [] });
	private readonly live = new Map<string, Live>();

	private checking = false;
	private checkAgain = false;
	private checkedAt = 0;
	private checkError = "";
	private cataloguedAt = 0;
	private free = 0;
	private size = 0;
	private lowSpace = false;
	private stopping = false;

	public get jobs() {
		return this.queue.data.jobs;
	}

	public async start() {
		for (const job of this.jobs) if (job.state === "active") job.state = "waiting";
		await this.measureSpace();
		if (hasToken()) void this.confirmLogin();
		setInterval(() => void this.tick(), 1000).unref();
	}

	/** Stop cleanly; unfinished downloads start again next time. */
	public async stop() {
		this.stopping = true;
		for (const { controller } of this.live.values()) controller.abort();
		for (let i = 0; i < 30 && this.live.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		this.queue.save();
		this.log.save();
	}

	private lastTick = { space: 0, login: 0 };
	private async tick() {
		if (this.stopping) return;
		const now = Date.now();
		for (const live of this.live.values()) {
			const seconds = (now - live.lastAt) / 1000;
			if (seconds < 2) continue;
			live.speed = Math.max(0, (live.bytes - live.lastBytes) / seconds);
			live.lastBytes = live.bytes;
			live.lastAt = now;
		}
		if (now - this.lastTick.space > 5000) {
			this.lastTick.space = now;
			await this.measureSpace();
		}
		// Floatplane couldn't be reached: try again every five minutes
		if (this.login.state === "unreachable" && now - this.lastTick.login > 5 * 60_000) void this.confirmLogin();
		if (this.login.state === "on" && now - this.checkedAt > settings.checkEvery * 60_000) void this.check();
		this.pump();
	}

	public event(text: string) {
		console.log(text);
		this.log.data.events.unshift({ at: Date.now(), text });
		this.log.data.events.length = Math.min(this.log.data.events.length, 300);
		this.log.saveSoon();
	}
	public get events() {
		return this.log.data.events;
	}

	// ---- signing in to Floatplane ----

	/** Start signing in: Floatplane gives an address and a code to approve there. */
	public async connect() {
		if (this.login.state === "on" || this.login.state === "starting" || this.login.state === "waiting") return;
		forgetToken();
		const attempt = ++this.attempt;
		this.login = { state: "starting" };
		// Resolves once there is a code to show (or it failed); approval comes later
		await new Promise<void>((shown) => {
			const login = newLogin((response) => {
				if (attempt !== this.attempt) return;
				this.login = {
					state: "waiting",
					url: response.verification_uri_complete ?? response.verification_uri,
					code: response.user_code,
					expires: Date.now() + (response.expires_in ?? 600) * 1000,
				};
				shown();
			});
			login.finished
				.then(({ username }) => {
					if (attempt !== this.attempt) return;
					login.accept();
					this.event(`Connected to Floatplane as ${username}`);
					this.signedIn(username);
				})
				.catch((err) => {
					if (attempt !== this.attempt) return;
					const reason = (<{ error?: string }>err).error;
					const expired = reason === "expired_token" || (this.login.state === "waiting" && Date.now() > this.login.expires - 15_000);
					let error = `Floatplane couldn't be asked: ${errorText(err)}`;
					if (expired) error = "The code ran out before it was approved. Try again.";
					if (reason === "access_denied") error = "The request was turned down at Floatplane.";
					this.login = { state: "off", error };
				})
				.finally(shown);
		});
	}
	public cancelConnect() {
		if (this.login.state !== "waiting" && this.login.state !== "starting") return;
		this.attempt++;
		this.login = { state: "off" };
	}
	public disconnect() {
		this.attempt++;
		forgetToken();
		this.login = { state: "off" };
		this.cataloguedAt = 0;
		this.event("Disconnected from Floatplane");
	}

	private async confirmLogin() {
		this.lastTick.login = Date.now();
		const attempt = this.attempt;
		try {
			const { username } = await fApi.user.self();
			if (attempt === this.attempt) this.signedIn(username);
		} catch (err) {
			if (attempt !== this.attempt) return;
			if (signedOut(err)) this.loginLost();
			else this.login = { state: "unreachable", error: errorText(err) };
		}
	}
	private signedIn(username: string) {
		this.login = { state: "on", username };
		this.checkedAt = 0;
	}
	private loginLost() {
		if (this.login.state === "off") return;
		forgetToken();
		this.login = { state: "off", error: "Floatplane signed this server out. Connect it again." };
		this.event("Floatplane signed this server out");
	}
	private needLogin() {
		if (this.login.state !== "on") throw new UserError("Connect Floatplane first.");
	}
	/** Notice when a request fails because the sign-in ended. */
	private noticed(err: unknown) {
		if (signedOut(err)) this.loginLost();
		return err;
	}

	// ---- creators and channels ----

	public get creators() {
		return Object.values(settings.creators).filter(({ active }) => active);
	}

	/** Ask Floatplane which creators this account follows, and their channels. */
	public async refreshCatalogue() {
		this.needLogin();
		const subscriptions = await fApi.user.subscriptions();
		const ids = [...new Set(subscriptions.map(({ creator }) => creator))];
		for (const creator of Object.values(settings.creators)) creator.active = ids.includes(creator.id);
		for (const id of ids) {
			const info = await creatorInfo(id).catch(() => undefined);
			const plan = subscriptions.find(({ creator }) => creator === id)?.plan?.title;
			const creator = (settings.creators[id] ??= { id, title: info?.title ?? plan ?? "Floatplane", active: true, channels: [] });
			creator.title = info?.title ?? creator.title;
			creator.icon = info?.icon?.path ?? creator.icon;
			creator.cover = info?.cover?.path ?? creator.cover;

			const known = (match: Match) => creator.channels.find((c) => c.match.channelId === match.channelId && c.match.titleIncludes === match.titleIncludes);
			const extras = (extraChannels[id] ?? []).map(({ title, match }) => known(match) ?? this.newChannel(title, match));
			const channels = (await fApi.creator.channels([id]))
				.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
				.map(({ id: channelId, title, about, icon, cover }): Channel => {
					const channel = known({ channelId }) ?? this.newChannel(this.uniqueTitle(title, creator), { channelId });
					return Object.assign(channel, { about: about ?? "", icon: icon?.path, cover: cover?.path });
				});
			// Channels Floatplane no longer lists stay if they're in use
			const gone = creator.channels.filter((c) => c.on && !extras.includes(c) && !channels.includes(c));
			creator.channels = [...extras, ...channels, ...gone];
		}
		this.cataloguedAt = Date.now();
		saveSettings();
	}
	private newChannel(title: string, match: Match): Channel {
		return { title, match, on: false, from: 0, scannedTo: 0, keepDays: 0, about: "" };
	}
	/** Two creators can have a channel with the same name, but not the same folder. */
	private uniqueTitle(title: string, creator: Creator) {
		const taken = Object.values(settings.creators).some((other) => other !== creator && other.channels.some((c) => c.title.toLowerCase() === title.toLowerCase()));
		return taken ? `${title} (${creator.title})` : title;
	}

	/**
	 * Turn channels on or off. `back`: how many older videos to get
	 * (-1: all, undefined: leave as it is; 0 for a channel just turned on).
	 */
	public setChannels(creatorId: string, changes: { index: number; on: boolean; back?: number; keepDays: number }[]) {
		const creator = settings.creators[creatorId];
		if (creator === undefined) throw new UserError("That creator isn't in the list any more.");
		for (const { index, on, back, keepDays } of changes) {
			const channel = creator.channels[index];
			if (channel === undefined) continue;
			channel.keepDays = keepDays;
			if (on && (!channel.on || back !== undefined)) {
				channel.from = channel.on ? channel.from : Date.now();
				channel.back = back ?? 0;
				channel.scannedTo = 0;
				if (!channel.on) this.event(`Turned on ${channel.title}`);
			}
			if (!on && channel.on) {
				// Take its waiting videos off the list; turning it on again finds them again
				for (const job of this.jobs.filter((j) => j.state !== "active" && !j.picked && j.info.channelTitle === channel.title)) {
					delete this.queue.data.seen[job.info.postId];
					this.discard(job);
				}
				channel.back = undefined;
				this.event(`Turned off ${channel.title}`);
			}
			channel.on = on;
		}
		saveSettings();
		this.queue.save();
		if (this.login.state === "on") void this.check();
	}

	// ---- looking for new videos ----

	public async check() {
		if (this.login.state !== "on") return;
		if (this.checking) {
			this.checkAgain = true;
			return;
		}
		this.checking = true;
		try {
			do {
				this.checkAgain = false;
				this.checkedAt = Date.now();
				if (Date.now() - this.cataloguedAt > 6 * 60 * 60_000) await this.refreshCatalogue();
				for (const creator of this.creators) {
					// Channels on the same Floatplane channel are looked through together
					const sources = new Map<string | undefined, Channel[]>();
					for (const channel of creator.channels) if (channel.on) sources.set(channel.match.channelId, [...(sources.get(channel.match.channelId) ?? []), channel]);
					for (const [channelId, channels] of sources) await this.lookThrough(creator, channelId, channels);
				}
				await this.deleteOld();
				this.checkError = "";
			} while (this.checkAgain && !this.stopping);
		} catch (err) {
			this.noticed(err);
			// Signed out: the page already says so
			this.checkError = this.login.state === "on" ? errorText(err) : "";
			console.error(`Looking for new videos: ${errorText(err)}`);
		} finally {
			this.checking = false;
			this.checkedAt = Date.now();
			this.queue.save();
		}
	}

	/** Go through a channel's posts, newest first, as far back as its settings ask. */
	private async lookThrough(creator: Creator, channelId: string | undefined, channels: Channel[]) {
		const asked = new Map(channels.map((channel) => [channel, { back: channel.back, count: 0, oldest: channel.from }]));
		let newest = 0;
		for await (const post of fApi.creator.blogPostsIterable(creator.id, { channel: channelId, hasVideo: true, limit: 20 })) {
			if (this.stopping || this.login.state !== "on") return;
			const released = Date.parse(post.releaseDate);
			newest = Math.max(newest, released);

			const channel = channelFor(creator, post);
			const want = channel && asked.get(channel);
			if (channel?.on && want) {
				want.count++;
				const older = want.back !== undefined && (want.back === -1 || want.count <= want.back);
				if (older) want.oldest = Math.min(want.oldest, released);
				if ((older || released >= channel.from) && this.queue.data.seen[post.id] === undefined) {
					if (await this.addPost(post.id, creator, channel, false)) this.queue.data.seen[post.id] = 1;
					this.queue.saveSoon();
					this.pump();
					// Easy on Floatplane when going through hundreds of posts
					await new Promise((resolve) => setTimeout(resolve, 250));
				}
			}

			const done = channels.every((c) => {
				const { back, count } = asked.get(c)!;
				if (!c.on) return true;
				if (back === undefined) return released < Math.max(c.from, c.scannedTo - overlap);
				return back !== -1 && count >= back && released < c.from;
			});
			if (done) break;
		}
		for (const channel of channels) {
			const { back, oldest } = asked.get(channel)!;
			// Changed on the Channels page while looking: that's for the next round
			if (channel.back !== back || !channel.on) continue;
			channel.from = oldest;
			channel.back = undefined;
			channel.scannedTo = Math.max(channel.scannedTo, newest);
		}
		saveSettings();
	}

	/**
	 * Put a post's videos in the queue. Returns false if some of them aren't
	 * ready yet (still being processed at Floatplane), to look again later.
	 */
	private async addPost(postId: string, creator: Creator | undefined, channel: Channel | undefined, picked: boolean) {
		const post = await fApi.content.post(postId);
		const videos = [...(post.videoAttachments ?? [])]
			.sort((a, b) => post.attachmentOrder.indexOf(a.id) - post.attachmentOrder.indexOf(b.id))
			.filter(({ title }) => !(post.channel?.id === captionVideoChannel && title?.toLowerCase().startsWith("caption")));
		if (picked && videos.length === 0) throw new UserError(`"${post.title}" has no video this account can download.`);

		const channelTitle = channel?.title ?? post.channel?.title ?? post.creator?.title ?? "Floatplane";
		const released = Date.parse(post.releaseDate);
		if (!picked && channel && channel.keepDays > 0 && released < Date.now() - channel.keepDays * day) return true;

		let ready = true;
		for (const [index, video] of videos.entries()) {
			if (video.isProcessing) {
				ready = false;
				if (picked) throw new UserError(`"${post.title}" is still being processed at Floatplane. Try again later.`);
				continue;
			}
			const waiting = this.jobs.find(({ id }) => id === video.id);
			if (waiting) {
				if (picked) this.first(waiting);
				continue;
			}
			const saved = Attachment.get(video.id);
			if (saved?.finishedAt !== undefined && (!picked || (await fileBytes(`${saved.filePath}.mp4`)) !== -1)) continue;

			const title = videos.length > 1 ? joinTitles(post.title, video.title) : post.title;
			this.jobs.push({
				id: video.id,
				picked,
				state: "waiting",
				added: Date.now(),
				tries: 0,
				info: {
					attachmentId: video.id,
					postId: post.id,
					picked,
					channelTitle,
					creatorTitle: creator?.title ?? post.creator?.title ?? channelTitle,
					videoTitle: settings.stripPrefixes ? stripPrefix(title, channelTitle) : title.trim(),
					description: post.text ?? "",
					artworkUrl: (videos.length > 1 ? (video.thumbnail ?? post.thumbnail) : (post.thumbnail ?? video.thumbnail))?.path,
					duration: video.duration,
					// Videos in one post come out together: a minute apart keeps their episode numbers different
					releaseDate: released + index * 60_000,
				},
			});
		}
		return ready;
	}

	/** Delete videos older than their channel keeps them. Ones chosen by hand stay. */
	private async deleteOld() {
		for (const creator of Object.values(settings.creators)) {
			for (const { title, keepDays } of creator.channels) {
				if (keepDays <= 0) continue;
				const before = Date.now() - keepDays * day;
				const old = Attachment.all().filter((a) => a.channelTitle === title && !a.picked && a.finishedAt !== undefined && a.releaseDate < before);
				for (const { attachmentId } of old) await Attachment.delete(attachmentId);
				if (old.length > 0) this.event(`Deleted ${old.length} ${title} video${old.length === 1 ? "" : "s"} older than ${keepDays} days`);
			}
		}
	}

	// ---- browsing and choosing by hand ----

	public async browse({ creatorId, index, search, page }: { creatorId: string; index?: number; search: string; page: number }) {
		this.needLogin();
		const creator = settings.creators[creatorId];
		if (creator === undefined) throw new UserError("That creator isn't in the list any more.");
		const channel = index === undefined ? undefined : creator.channels[index];
		const only = channel?.match.titleIncludes;
		const posts = await fApi.creator
			.blogPosts(creatorId, {
				hasVideo: true,
				limit: 20,
				fetchAfter: page * 20,
				channel: channel?.match.channelId,
				// A show inside a channel: Floatplane's search finds it by its title
				search: [search, only?.replace(/[^\p{L}\p{N}\s]/gu, " ").trim()].filter(Boolean).join(" ") || undefined,
			})
			.catch((err) => {
				throw this.noticed(err);
			});
		const saved = Attachment.all().filter((a) => a.finishedAt !== undefined);
		return {
			more: posts.length === 20,
			posts: posts
				.filter(({ title }) => only === undefined || title.toLowerCase().includes(only))
				.map((post) => {
					const job = this.jobs.find((j) => j.info.postId === post.id);
					return {
						id: post.id,
						title: post.title,
						released: Date.parse(post.releaseDate),
						duration: post.metadata?.videoDuration ?? 0,
						videos: post.metadata?.videoCount ?? 1,
						image: smallImage(post.thumbnail),
						channel: channelFor(creator, post)?.title ?? "",
						locked: post.isAccessible === false,
						state: job ? job.state : saved.some((a) => a.postId === post.id) ? "saved" : "",
					};
				}),
		};
	}

	/** Download posts chosen by hand, before anything else in the queue. */
	public async pick(postIds: string[]) {
		this.needLogin();
		const before = this.jobs.length;
		try {
			for (const postId of postIds) {
				const post = await fApi.content.post(postId);
				const creator = settings.creators[post.creator?.id];
				await this.addPost(postId, creator, creator && channelFor(creator, post), true);
				this.queue.data.seen[postId] = 1;
			}
		} catch (err) {
			this.noticed(err);
			if (statusOf(err) === 404 || statusOf(err) === 400) throw new UserError("Floatplane has no post with that address.");
			throw err;
		} finally {
			this.queue.save();
			this.pump();
		}
		const added = this.jobs.length - before;
		if (added > 0) this.event(`Added ${added} video${added === 1 ? "" : "s"} by hand`);
		return added;
	}

	// ---- the queue ----

	/** Take a job that isn't running off the list, with anything it left behind. */
	private discard(job: Job) {
		this.jobs.splice(this.jobs.indexOf(job), 1);
		const info = Attachment.get(job.id);
		if (info !== undefined && info.finishedAt === undefined) void Attachment.delete(job.id).catch(nll);
	}
	private find(id: string) {
		const job = this.jobs.find((j) => j.id === id);
		if (job === undefined) throw new UserError("That download isn't in the list any more.");
		return job;
	}
	private first(job: Job) {
		job.picked = true;
		job.info.picked = true;
		if (job.state === "failed") job.state = "waiting";
		job.tries = 0;
		job.retryAt = undefined;
	}
	/** Try again, or move to the front. */
	public next(id: string) {
		this.first(this.find(id));
		this.queue.save();
		this.pump();
	}
	public retryFailed() {
		for (const job of this.jobs) if (job.state === "failed") Object.assign(job, { state: "waiting", tries: 0, retryAt: undefined });
		this.queue.save();
		this.pump();
	}
	/** Take a download off the list, stopping it if it's running. */
	public remove(id: string) {
		const job = this.find(id);
		const live = this.live.get(id);
		if (live) {
			// run() cleans up once it has stopped
			live.removed = true;
			live.controller.abort();
			this.jobs.splice(this.jobs.indexOf(job), 1);
		} else this.discard(job);
		this.queue.save();
		this.event(`Removed ${job.info.videoTitle} from the list`);
	}
	/** Take everything that isn't running off the list. */
	public clearWaiting() {
		const waiting = this.jobs.filter(({ state }) => state !== "active");
		for (const job of waiting) this.discard(job);
		this.queue.save();
		if (waiting.length > 0) this.event(`Removed ${waiting.length} waiting download${waiting.length === 1 ? "" : "s"} from the list`);
	}
	/** Delete a finished video's files. */
	public async deleteVideo(id: string) {
		const info = Attachment.get(id);
		if (info === undefined || this.live.has(id)) throw new UserError("That video isn't in the list any more.");
		await Attachment.delete(id);
		await this.measureSpace();
		this.event(`Deleted ${info.videoTitle}`);
	}
	public setPaused(paused: boolean) {
		settings.paused = paused;
		saveSettings();
		this.pump();
	}

	private async measureSpace() {
		try {
			const { bavail, blocks, bsize } = await statfs(config.mediaDir);
			this.free = bavail * bsize;
			this.size = blocks * bsize;
		} catch {
			this.free = 0;
		}
	}

	/** Start as many downloads as may run now. */
	private pump() {
		if (this.stopping || settings.paused || this.login.state !== "on") return;
		while (this.live.size < settings.parallel) {
			const now = Date.now();
			const ready = this.jobs.filter((j) => j.state === "waiting" && !this.live.has(j.id) && (j.retryAt ?? 0) <= now);
			const job = ready.find(({ picked }) => picked) ?? ready[0];
			if (job === undefined) return;
			const stillToCome = [...this.live.values()].reduce((sum, { bytes, total }) => sum + Math.max(0, total - bytes), 0);
			this.lowSpace = this.free - stillToCome < settings.keepFree * 1e9;
			if (this.lowSpace) return;
			void this.run(job);
		}
	}

	private async run(job: Job) {
		const live: Live = { controller: new AbortController(), removed: false, step: "Starting", bytes: 0, total: 0, speed: 0, lastBytes: 0, lastAt: Date.now() };
		this.live.set(job.id, live);
		job.state = "active";
		this.queue.saveSoon();
		const { info } = job;
		const video = new Video({ ...info, picked: job.picked, releaseDate: new Date(info.releaseDate) }, live.controller.signal, (progress) => Object.assign(live, progress));
		try {
			const creator = Object.values(settings.creators).find((c) => c.channels.some(({ title }) => title === info.channelTitle));
			await prepareShow(
				info.channelTitle,
				creator,
				creator?.channels.find(({ title }) => title === info.channelTitle),
			);
			await video.download();
			if (this.jobs.includes(job)) this.jobs.splice(this.jobs.indexOf(job), 1);
			this.event(`Downloaded ${info.videoTitle} (${info.channelTitle})`);
			refreshLibraries();
		} catch (err) {
			this.noticed(err);
			if (live.removed) await video.cleanUp().catch(nll);
			// Not this video's fault: it starts again after the restart or the next sign-in
			else if (this.stopping || this.login.state !== "on") job.state = "waiting";
			else {
				job.error = errorText(err);
				console.error(`[${info.videoTitle}] ${job.error}`);
				const wait = retryAfter[job.tries++];
				job.state = wait === undefined ? "failed" : "waiting";
				job.retryAt = wait === undefined ? undefined : Date.now() + wait;
				if (wait === undefined) this.event(`Couldn't download ${info.videoTitle}: ${job.error}`);
			}
		} finally {
			this.live.delete(job.id);
			this.queue.save();
			await this.measureSpace();
			this.pump();
		}
	}

	// ---- settings ----

	public get settings(): Readonly<Settings> {
		return settings;
	}
	public saveSettings(changes: Partial<Pick<Settings, "quality" | "parallel" | "speedLimit" | "keepFree" | "captions" | "stripPrefixes" | "checkEvery">>) {
		Object.assign(settings, changes);
		saveSettings();
		this.event("Changed the settings");
		this.pump();
	}
	/** An empty key keeps the one that's saved; an empty address turns it off. */
	public async saveJellyfin(url: string, apiKey: string) {
		const before = { ...settings.jellyfin };
		settings.jellyfin = url === "" ? { url: "", apiKey: "" } : { url, apiKey: apiKey || before.apiKey };
		try {
			const name = jellyfinConfigured() ? await jellyfinName() : "";
			saveSettings();
			return name;
		} catch (err) {
			settings.jellyfin = before;
			throw new UserError(`${errorText(err)}. Nothing was changed.`);
		}
	}

	// ---- for the pages ----

	public view() {
		const finished = Attachment.all().filter((a) => a.finishedAt !== undefined);
		const perChannel: Record<string, { count: number; bytes: number }> = {};
		for (const { channelTitle, muxedBytes } of finished) {
			const sum = (perChannel[channelTitle] ??= { count: 0, bytes: 0 });
			sum.count++;
			sum.bytes += muxedBytes ?? 0;
		}
		const order = { active: 0, waiting: 1, failed: 2 };
		return {
			login: this.login,
			paused: settings.paused,
			lowSpace: this.lowSpace && this.jobs.some(({ state }) => state === "waiting"),
			free: this.free,
			size: this.size,
			checking: this.checking,
			checkedAt: this.checkedAt,
			checkError: this.checkError,
			perChannel,
			finishedCount: finished.length,
			finishedBytes: finished.reduce((sum, a) => sum + (a.muxedBytes ?? 0), 0),
			finished: finished
				.sort((a, b) => b.finishedAt! - a.finishedAt!)
				.slice(0, 50)
				.map((a) => ({ id: a.attachmentId, title: a.videoTitle, channel: a.channelTitle, bytes: a.muxedBytes ?? 0, at: a.finishedAt!, released: a.releaseDate })),
			jobs: [...this.jobs]
				.sort((a, b) => order[a.state] - order[b.state] || Number(b.picked) - Number(a.picked) || a.added - b.added)
				.map((job) => {
					const live = this.live.get(job.id);
					return {
						id: job.id,
						title: job.info.videoTitle,
						channel: job.info.channelTitle,
						released: job.info.releaseDate,
						duration: job.info.duration ?? 0,
						picked: job.picked,
						state: job.state,
						error: job.error ?? "",
						retryAt: job.retryAt ?? 0,
						step: live?.step ?? "",
						bytes: live?.bytes ?? 0,
						total: live?.total ?? 0,
						speed: live?.speed ?? 0,
					};
				}),
		};
	}
	public readonly qualities = qualities;
	public jellyfinOn = jellyfinConfigured;
}
