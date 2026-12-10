import { defineConfig } from "vitest/config";

// Fast unit tests in plain Node (no Cloudflare runtime needed). Run: npm run test:unit
export default defineConfig({
	test: {
		include: ["test-unit/**/*.test.ts"],
		environment: "node",
	},
});
