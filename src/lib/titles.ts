import type { BlogPost, ContentPost } from "./floatplane";
import type { Channel, Creator } from "./settings";

const separators = /(?:\s+|^)((?:[^.,;:!?-]+[\s]*[.,;:!?-]+)+)(?:\s+|$)/g;

/** A post with several videos: "Post title - Video title", without saying the same thing twice. */
export const joinTitles = (postTitle: string, videoTitle: string) => {
	const post = postTitle.trim();
	const video = videoTitle.trim();
	if (video === "" || video.toLowerCase() === post.toLowerCase()) return post;
	const postSentences = post.match(separators)?.map((sentence) => sentence.trim());
	const videoSentences = video.match(separators)?.map((sentence) => sentence.trim());
	const unique = videoSentences?.filter((sentence) => !postSentences?.includes(sentence));
	if (unique === undefined || unique.length === 0) return `${post} - ${video}`;
	// Without the last separator
	return `${post} - ${unique.join(" ")}`.trim().replace(/[\s]*[.,;:!?-]+[\s]*$/, "");
};

const escapeRegExp = (text: string) => text.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
const knownPrefixes = /^(?:(?:MA|FP Exclusive|TL Short|TL|TQ|TJM|SC|CSF):\s+|Livestream VOD\s+[–-]\s+|TalkLinked\s*[:–-]\s*)/i;

/** "TL: New GPUs" → "New GPUs": in its own channel the prefix says nothing. */
export const stripPrefix = (title: string, channelTitle: string) =>
	title
		.replace(new RegExp(`^${escapeRegExp(channelTitle)}\\s*[:–-]\\s*`, "i"), "")
		.replace(knownPrefixes, "")
		.replace(/\s{2,}/g, " ")
		.trim() || title.trim();

/** The first channel a post belongs to. */
export const channelFor = (creator: Creator, post: Pick<BlogPost | ContentPost, "title" | "channel">): Channel | undefined => {
	const channelId = typeof post.channel === "string" ? post.channel : post.channel?.id;
	const title = post.title.toLowerCase();
	return creator.channels.find(
		({ match }) => (match.channelId === undefined || match.channelId === channelId) && (match.titleIncludes === undefined || title.includes(match.titleIncludes)),
	);
};
