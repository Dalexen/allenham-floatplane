import { Floatplane, type AuthToken, type OnDeviceCode } from "floatplane";
import type { ContentPost } from "floatplane/content";
import type { BlogPost, CreatorChannel } from "floatplane/creator";
import { config } from "./config";
import { JsonFile } from "./JsonFile";
import upstream from "../../package.json" with { type: "json" };

export const version: string = upstream.version;

const tokenFile = new JsonFile<{ authToken?: AuthToken }>(`${config.dataDir}/auth.json`, {}, 0o600);

// The original downloader's name at Floatplane: this is a changed copy of it
const app = { clientId: "floatplane-downloader", serverUrl: config.floatplaneAuthUrl };
const userAgent = `Floatplane-Downloader/${upstream.upstreamVersion} (fork; Inrix, +https://github.com/Inrixia/Floatplane-Downloader), CFNetwork`;

export const fApi = new Floatplane({
	baseUrl: config.floatplaneUrl,
	authConfig: {
		...app,
		authToken: tokenFile.data.authToken,
		onAuthToken: (authToken) => {
			tokenFile.data.authToken = authToken;
			tokenFile.save();
		},
		// Signing in only ever starts from a page (see newLogin)
		onDeviceCode: () => {
			throw new Error("Not signed in to Floatplane");
		},
	},
	userAgent,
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

/**
 * One try at signing in, kept apart from the sign-in that's in use: a try that
 * was stopped can still be approved at Floatplane minutes later, and must not
 * change anything here then. `accept` makes a finished one the sign-in to use.
 */
export const newLogin = (onDeviceCode: OnDeviceCode) => {
	const attempt = new Floatplane({ baseUrl: config.floatplaneUrl, userAgent, authConfig: { ...app, onDeviceCode } });
	return {
		finished: attempt.deviceLogin(),
		accept: () => {
			fApi.authConfig.authToken = tokenFile.data.authToken = attempt.authConfig.authToken;
			tokenFile.save();
		},
	};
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
