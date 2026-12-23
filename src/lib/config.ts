// ============================================================================
// config.ts — every setting the app reads from its environment. All are
// optional; the defaults suit the container described in zimaos/compose.yaml.
// Choices made on the app's pages (quality, channels...) are in settings.ts.
// ============================================================================
const env = (name: string, fallback = "") => {
	const value = process.env[name]?.trim();
	return value ? value : fallback;
};

export const config = {
	appName: env("APP_NAME", "Floatplane Downloader"),
	/** The pages */
	port: Number(env("WEB_PORT", "8101")),
	/** Settings, sign-ins, the queue */
	dataDir: env("DATA_DIR", "/data"),
	/** Where the videos go: a folder Jellyfin can see */
	mediaDir: env("MEDIA_DIR", "/media"),
	/** What to call that folder on the pages */
	mediaLabel: env("MEDIA_LABEL", "Media/Floatplane"),
	/** Give new files to this user and group (Jellyfin's), when running as root */
	uid: env("PUID") === "" ? undefined : Number(env("PUID")),
	gid: env("PGID") === "" ? undefined : Number(env("PGID")),
	ffmpeg: env("FFMPEG", "ffmpeg"),
	/** false: only home-network and VPN addresses may connect */
	allowPublic: env("ALLOW_PUBLIC", "false") === "true",
	webmailUrl: env("WEBMAIL_URL"),
	accountsUrl: env("ACCOUNTS_URL"),
	/** Floatplane itself. Only the tests change these. */
	floatplaneUrl: env("FLOATPLANE_URL", "https://www.floatplane.com"),
	floatplaneAuthUrl: env("FLOATPLANE_AUTH_URL", "https://auth.floatplane.com/realms/floatplane"),
	/** Floatplane allows two download requests a minute. Only the tests change this. */
	deliveryWindowMs: Number(env("DELIVERY_WINDOW_MS", "65000")),
};
