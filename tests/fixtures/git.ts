import { execFileSync } from "node:child_process";
import type { TestContext } from "node:test";
import { temporaryDirectory } from "./test-helpers.ts";

export function gitRepository(t: TestContext, branch = "main") {
	const cwd = temporaryDirectory(t, "open-tui-git-");
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	git("init", "-b", branch);
	let revision = 0;
	const commit = () => {
		git("add", ".");
		git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", String(++revision));
	};
	return { cwd, git, commit };
}

export function refreshRepository(t: TestContext, branch?: string) {
	const repo = gitRepository(t, branch);
	repo.commit();
	return repo;
}
