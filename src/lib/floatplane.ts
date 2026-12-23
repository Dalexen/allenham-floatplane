import { Floatplane, type AuthToken } from "floatplane";
import type { ContentPost } from "floatplane/content";
import type { BlogPost, CreatorChannel } from "floatplane/creator";
import { config } from "./config";
import { JsonFile } from "./JsonFile";
import upstream from "../../package.json" with { type: "json" };

export const version: string = upstream.version;

const tokenFile = new JsonFile<{ authToken?: AuthToken }>(`${config.dataDir}/auth.json`, {}, 0o600);

export const fApi = new Floatplane({
	baseUrl: config.floatplaneUrl,
	authConfig: {
		// The original downloader's name at Floatplane: this is a changed copy of it
		clientId: "floatplane-downloader",
		serverUrl: config.floatplaneAuthUrl,
		authToken: tokenFile.data.authToken,
		onAuthToken: (authToken) => {
			tokenFile.data.authToken = authToken;
			tokenFile.save();
		},
		// Signing in only ever starts from the Settings page (see Engine.connect)
		onDeviceCode: () => {
			throw new Error("Not signed in to Floatplane");
		},
	},
	userAgent: `Floatplane-Downloader/${upstream.upstreamVersion} (fork; Inrix, +https://github.com/Inrixia/Floatplane-Downloader), CFNetwork`,
});

// Two requests at once must not both renew the sign-in: the second would use
// a renewal code the first has already used up.
const refresh = fApi.refreshAuthToken;
let refreshing: Promise<unknown> | undefined;
fApi.refreshAuthToken = async () => {
	if (!fApi.authConfig.authToken) throw new Error("Not signed in to Floatplane");
	refreshing ??= refresh().finally(() => (refreshing = undefined));
	await refreshing;
};

export const hasToken = () => fApi.authConfig.authToken !== undefined;
export const forgetToken = () => {
	fApi.authConfig.authToken = undefined;
	delete tokenFile.data.authToken;
	tokenFile.save();
};

export type CreatorInfo = {
	id: string;
	title: string;
	icon?: { path: string } | null;
	cover?: { path: string } | null;
};
export const creatorInfo = (id: string): Promise<CreatorInfo> => fApi.got(`${config.floatplaneUrl}/api/v3/creator/info?id=${encodeURIComponent(id)}`).json<CreatorInfo>();

export type { BlogPost, ContentPost, CreatorChannel };
