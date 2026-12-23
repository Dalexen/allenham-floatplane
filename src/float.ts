import { config } from "./lib/config";
import { version } from "./lib/floatplane";
import { Engine, UserError } from "./Engine";
import { startWeb } from "./web/server.cjs";

if (process.argv.includes("--sanityCheck")) {
	console.log(`Sanity check passed: ${version}`);
	process.exit(0);
}

const engine = new Engine();
void engine.start().then(() => {
	const server = startWeb(engine, { config, version, UserError });
	for (const signal of ["SIGTERM", "SIGINT"] as const) {
		process.on(signal, () => {
			server.close();
			void engine.stop().finally(() => process.exit(0));
		});
	}
});
