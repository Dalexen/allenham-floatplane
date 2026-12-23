import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { ServerResponse } from "node:http";

// ============================================================================
// fake-floatplane.ts — a pretend Floatplane, with made-up creators and
// two-second videos: signing in with a code, subscriptions, channels, posts
// and downloads. Stricter than it needs to be where the real one is strict:
// renewal codes work once, and nothing answers without a valid sign-in.
// ============================================================================
const day = 24 * 60 * 60 * 1000;
/** The creator with shows inside its channels (see extraChannels in settings.ts) */
export const creatorId = "59f94c0bdd241b70349eb72b";
const showChannel = "63fe42c309e691e4e36de93d";

type Post = { id: string; title: string; channel: string; creator: string; released: Date; videos: { id: string; title: string; isProcessing?: boolean }[]; locked?: boolean };

export const startFake = async (port: number, folder: string) => {
	mkdirSync(folder, { recursive: true });
	const run = (command: string, ...args: string[]) => execFileSync(command, args, { stdio: "pipe" });
	// prettier-ignore
	run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", `${folder}/key.pem`, "-out", `${folder}/cert.pem`);
	for (const [name, size] of [["360p", "640x360"], ["1080p", "1920x1080"]]) {
		// prettier-ignore
		run("ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=25`, "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", `${folder}/${name}.mp4`);
	}
	run("ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360", "-frames:v", "1", `${folder}/picture.jpeg`);

	const url = `https://localhost:${port}`;
	const issuer = `${url}/realms/floatplane`;
	// Videos and pictures come from another address, like the real ones
	const files = `https://127.0.0.1:${port}`;
	const state = {
		url,
		cert: `${folder}/cert.pem`,
		/** Codes given out → whether someone approved them */
		codes: new Map<string, boolean>(),
		/** Everything asked for, to check what the app does and doesn't do */
		requests: <string[]>[],
		deliveries: <string[]>[],
		/** Cut these videos' downloads short, once each */
		cutShort: new Set<string>(["video-broken"]),
		/** Stop accepting any sign-in */
		revoked: false,
		badRefreshes: 0,
		/** The sign-in was sent to a download server */
		leaks: 0,
		agents: new Set<string>(),
	};

	const noon = new Date();
	noon.setUTCHours(12, 0, 0, 0);
	const at = (days: number) => new Date(noon.getTime() - days * day);
	const post = (id: string, title: string, channel: string, days: number, more: Partial<Post> = {}): Post => ({
		id,
		title,
		channel,
		creator: creatorId,
		released: at(days),
		videos: [{ id: `video-${id}`, title }],
		...more,
	});
	const posts: Post[] = [
		...Array.from({ length: 45 }, (_, i) => post(`main${i}`, `Example Tech: Video number ${i}`, "c-main", i + 1)),
		post("show1", "Something happened - WAN Show December 18", showChannel, 5),
		post("extra1", "A look <behind> the scenes & more", showChannel, 6),
		post("two", "The big build", "c-shorts", 7, {
			videos: [
				{ id: "video-two-b", title: "Part 2" },
				{ id: "video-two-a", title: "Part 1" },
			],
		}),
		post("broken", "A bumpy download", "c-shorts", 8),
		post("processing", "Not ready yet", "c-shorts", 9, { videos: [{ id: "video-processing", title: "Not ready yet", isProcessing: true }] }),
		post("locked", "For another plan", "c-shorts", 10, { locked: true }),
		post("other1", "From someone else", "c-other", 3, { creator: "creator-two" }),
	];
	/** A new video comes out */
	const publish = (id: string, title: string, channel = "c-main") => posts.push({ ...post(id, title, channel, 0), released: new Date() });

	const image = { width: 1920, height: 1080, path: `${files}/images/picture.jpeg`, childImages: [{ width: 400, height: 225, path: `${files}/images/small.jpeg` }] };
	const icon = { width: 640, height: 360, path: `${files}/images/icon.jpeg`, childImages: [] };
	const channel = (id: string, title: string, creator: string, order: number) => ({ id, creator, title, urlname: id, about: `All about <b>${title}</b>`, order, icon, cover: image, card: null, socialLinks: {} });
	const channels = [
		channel("c-main", "Example Tech", creatorId, 0),
		channel(showChannel, "Example Extras", creatorId, 1),
		channel("c-shorts", "Example Projects", creatorId, 2),
		// The same name as another creator's channel
		channel("c-other", "Example Tech", "creator-two", 0),
	];
	const summary = (p: Post) => ({
		id: p.id,
		guid: p.id,
		title: p.title,
		text: `<p>About <b>${p.title.replace(/</g, "&lt;")}</b></p><p>A second line; with = signs # and such.</p>`,
		type: "blogPost",
		channel: channels.find(({ id }) => id === p.channel),
		tags: [],
		attachmentOrder: [...p.videos].sort((a, b) => a.title.localeCompare(b.title)).map(({ id }) => id),
		metadata: { hasVideo: true, videoCount: p.videos.length, videoDuration: 2, hasAudio: false, hasPicture: false, hasGallery: false },
		releaseDate: p.released.toISOString(),
		creator: { id: p.creator, title: p.creator === creatorId ? "Example Media" : "Another Creator" },
		thumbnail: image,
		isAccessible: !p.locked,
	});

	let access = "";
	let renewal = "";
	const tokens = () => {
		access = randomBytes(12).toString("hex");
		renewal = randomBytes(12).toString("hex");
		// Under a minute: the app renews it before every request
		return { access_token: access, refresh_token: renewal, token_type: "Bearer", expires_in: 50, scope: "openid" };
	};

	const json = (res: ServerResponse, body: unknown, status = 200) => {
		res.writeHead(status, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body));
	};
	const video = (res: ServerResponse, path: string, id: string) => {
		const body = readFileSync(`${folder}/${path}`);
		res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": body.length });
		if (state.cutShort.delete(id)) {
			res.write(body.subarray(0, 1000), () => res.destroy());
			return;
		}
		res.end(body);
	};

	const server = createServer({ key: readFileSync(`${folder}/key.pem`), cert: readFileSync(`${folder}/cert.pem`) }, (req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const address = new URL(req.url!, url);
			const path = address.pathname.replace(/\/$/, "");
			const query = address.searchParams;
			state.requests.push(`${path}${address.search}`);

			// ---- signing in ----
			if (path === "/realms/floatplane/.well-known/openid-configuration") {
				return json(res, {
					issuer,
					authorization_endpoint: `${issuer}/auth`,
					token_endpoint: `${issuer}/token`,
					device_authorization_endpoint: `${issuer}/device`,
					jwks_uri: `${issuer}/certs`,
					response_types_supported: ["code"],
					subject_types_supported: ["public"],
					id_token_signing_alg_values_supported: ["RS256"],
				});
			}
			if (path === "/realms/floatplane/device") {
				const code = `ABCD-EFG${state.codes.size + 1}`;
				state.codes.set(code, false);
				return json(res, { device_code: `device ${code}`, user_code: code, verification_uri: `${url}/device`, verification_uri_complete: `${url}/device?user_code=${code}`, expires_in: 600, interval: 1 });
			}
			if (path === "/realms/floatplane/token") {
				const form = new URLSearchParams(body);
				if (form.get("client_id") !== "floatplane-downloader") return json(res, { error: "invalid_client" }, 401);
				if (form.get("grant_type") === "refresh_token") {
					if (state.revoked || form.get("refresh_token") !== renewal) {
						if (!state.revoked) state.badRefreshes++;
						return json(res, { error: "invalid_grant" }, 400);
					}
					return json(res, tokens());
				}
				const code = form.get("device_code")!.slice("device ".length);
				if (!state.codes.get(code)) return json(res, { error: "authorization_pending" }, 400);
				state.codes.set(code, false);
				// The first code is the one the test stops waiting for: its sign-in is another one, nobody's
				return json(res, code.endsWith("1") ? { access_token: "unused", refresh_token: "unused", token_type: "Bearer", expires_in: 3600 } : tokens());
			}

			// ---- files, which need no sign-in (their addresses are signed) ----
			if (/^\/(images|cdn|captions)/.test(path) && req.headers.authorization) state.leaks++;
			if (path.startsWith("/images/")) {
				res.writeHead(200, { "Content-Type": "image/jpeg" });
				return res.end(readFileSync(`${folder}/picture.jpeg`));
			}
			if (path.startsWith("/cdn/")) {
				const [, , id, file] = path.split("/");
				return video(res, file, id);
			}
			if (path === "/captions.vtt") return res.end("WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n");

			// ---- everything else needs the newest sign-in ----
			state.agents.add(req.headers["user-agent"] ?? "");
			if (state.revoked || access === "" || req.headers.authorization !== `Bearer ${access}`) return json(res, { message: "Unauthorized" }, 401);
			if (path === "/api/v3/user/self") return json(res, { id: "user", username: "example-user", email: "user@example.com" });
			if (path === "/api/v3/user/subscriptions") {
				// Two plans with the same creator
				return json(res, [creatorId, creatorId, "creator-two"].map((creator, i) => ({ creator, plan: { id: `plan${i}`, title: `Plan ${i}` } })));
			}
			if (path === "/api/v3/creator/info") return json(res, { id: query.get("id"), title: query.get("id") === creatorId ? "Example Media" : "Another Creator", icon, cover: image });
			if (path === "/api/v3/creator/channels/list") return json(res, channels.filter(({ creator }) => query.getAll("ids").join().includes(creator)));
			if (path === "/api/v3/content/creator") {
				const search = query.get("search")?.toLowerCase();
				const found = posts
					.filter((p) => p.creator === query.get("id") && (!query.get("channel") || p.channel === query.get("channel")))
					.filter((p) => !search || search.split(" ").every((word) => p.title.toLowerCase().includes(word)))
					.sort((a, b) => b.released.getTime() - a.released.getTime());
				const from = Number(query.get("fetchAfter") ?? 0);
				return json(res, found.slice(from, from + Number(query.get("limit") ?? 20)).map(summary));
			}
			if (path === "/api/v3/content/post") {
				const found = posts.find(({ id }) => id === query.get("id"));
				if (!found) return json(res, { message: "Not found" }, 404);
				return json(res, { ...summary(found), videoAttachments: found.locked ? [] : found.videos.map((v) => ({ ...v, guid: v.id, type: "video", duration: 2, isProcessing: v.isProcessing ?? false, thumbnail: image })) });
			}
			if (path === "/api/v3/content/video") return json(res, { id: query.get("id"), duration: 2, levels: [], textTracks: [{ id: "t", src: `${files}/captions.vtt`, kind: "captions", language: "en", processing: false }] });
			if (path === "/api/v3/delivery/info") {
				const id = query.get("entityId")!;
				state.deliveries.push(id);
				const variant = (label: string, order: number) => ({ name: label, label, url: `/cdn/${id}/${label}.mp4?token=secret`, order, hidden: false, enabled: true, meta: {} });
				return json(res, { groups: [{ origins: [{ url: files }], variants: [variant("360p", 0), variant("1080p", 1), { ...variant("2160p", 2), url: "", enabled: false }] }] });
			}
			return json(res, { message: `Nothing at ${path}` }, 404);
		});
	});
	await new Promise<void>((listening) => server.listen(port, listening));
	return Object.assign(state, { posts, publish, close: () => server.close() });
};
