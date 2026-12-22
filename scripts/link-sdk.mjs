// Development only. Use the same release as pi-roam, including its type packages.
import { mkdir, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const executable = await realpath(process.argv[2] ?? join(homedir(), ".local/bin/pi-roam"));
const modules = resolve(dirname(executable), "../node_modules");
const local = fileURLToPath(new URL("../node_modules/", import.meta.url));
await realpath(join(modules, "@earendil-works/pi-roam/package.json"));
await mkdir(local, { recursive: true });
for (const name of ["@earendil-works", "@types", "react", "react-dom"]) {
	const target = await realpath(join(modules, name));
	const path = join(local, name);
	try {
		await symlink(target, path, "dir");
	} catch (error) {
		if (error.code !== "EEXIST" || (await realpath(path)) !== target) throw error;
	}
}
console.log(`Development SDK: ${modules}`);
