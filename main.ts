import { App, Notice, Plugin, PluginSettingTab, Setting, RequestUrlResponse, requestUrl } from "obsidian";

interface HyenaPullSettings {
	token: string;
	owner: string;
	repo: string;
	branch: string;
	pullOnStartup: boolean;
}

const DEFAULT_SETTINGS: HyenaPullSettings = {
	token: "",
	owner: "",
	repo: "",
	branch: "main",
	pullOnStartup: false,
};

interface HyenaPullState {
	lastSha: string | null;
	// path -> blob sha, as of the last successful pull
	lastTree: Record<string, string>;
}

const DEFAULT_STATE: HyenaPullState = {
	lastSha: null,
	lastTree: {},
};

const EXCLUDED_PREFIX = ".obsidian/";

function isExcludedPath(path: string): boolean {
	return path === ".obsidian" || path.startsWith(EXCLUDED_PREFIX);
}

function encodeApiPath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}

export default class HyenaPullPlugin extends Plugin {
	settings: HyenaPullSettings;
	state: HyenaPullState;
	private isPulling = false;

	async onload() {
		await this.loadSettingsAndState();

		this.addRibbonIcon("download", "Pull from GitHub (hyena-pull)", () => {
			void this.pull();
		});

		this.addCommand({
			id: "hyena-pull-from-github",
			name: "Pull from GitHub",
			callback: () => {
				void this.pull();
			},
		});

		this.addSettingTab(new HyenaPullSettingTab(this.app, this));

		if (this.settings.pullOnStartup) {
			this.app.workspace.onLayoutReady(() => {
				void this.pull();
			});
		}
	}

	onunload() {
		// no listeners/intervals registered outside Obsidian's own
		// register* helpers, so nothing to tear down manually.
	}

	async loadSettingsAndState() {
		const data = (await this.loadData()) as
			| { settings?: Partial<HyenaPullSettings>; state?: Partial<HyenaPullState> }
			| null
			| undefined;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings);
		this.state = Object.assign({}, DEFAULT_STATE, data?.state);
	}

	async saveSettings() {
		await this.persist();
	}

	private async persist() {
		await this.saveData({ settings: this.settings, state: this.state });
	}

	private apiHeaders(extra?: Record<string, string>): Record<string, string> {
		const headers: Record<string, string> = {
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			...extra,
		};
		if (this.settings.token) {
			headers["Authorization"] = `Bearer ${this.settings.token}`;
		}
		return headers;
	}

	private validateSettings(): string | null {
		if (!this.settings.owner.trim()) return "GitHub owner is not set.";
		if (!this.settings.repo.trim()) return "GitHub repo is not set.";
		if (!this.settings.branch.trim()) return "GitHub branch is not set.";
		return null;
	}

	private extractApiError(resp: RequestUrlResponse): string {
		try {
			const body = resp.json as { message?: string } | undefined;
			if (body && typeof body.message === "string") return body.message;
		} catch {
			// body wasn't JSON; fall through
		}
		try {
			return resp.text || "unknown error";
		} catch {
			return "unknown error";
		}
	}

	async pull(): Promise<void> {
		if (this.isPulling) {
			new Notice("Hyena Pull: a pull is already in progress.");
			return;
		}

		const validationError = this.validateSettings();
		if (validationError) {
			new Notice(`Hyena Pull: ${validationError}`);
			console.error(`Hyena Pull: ${validationError}`);
			return;
		}

		this.isPulling = true;
		try {
			await this.doPull();
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			console.error("Hyena Pull: pull failed", e);
			new Notice(`Hyena Pull: pull failed — ${message}`);
		} finally {
			this.isPulling = false;
		}
	}

	private async doPull(): Promise<void> {
		const { owner, repo, branch } = this.settings;
		new Notice("Hyena Pull: checking for updates…");

		const branchResp = await requestUrl({
			url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
				repo
			)}/branches/${encodeURIComponent(branch)}`,
			headers: this.apiHeaders(),
			throw: false,
		});

		if (branchResp.status !== 200) {
			throw new Error(
				`Failed to fetch branch info (HTTP ${branchResp.status}): ${this.extractApiError(branchResp)}`
			);
		}

		const headSha: string = branchResp.json?.commit?.sha;
		if (!headSha) {
			throw new Error("Branch response did not include a commit SHA.");
		}

		if (this.state.lastSha === headSha) {
			new Notice("Hyena Pull: Up to date.");
			return;
		}

		const treeResp = await requestUrl({
			url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
				repo
			)}/git/trees/${headSha}?recursive=1`,
			headers: this.apiHeaders(),
			throw: false,
		});

		if (treeResp.status !== 200) {
			throw new Error(
				`Failed to fetch tree (HTTP ${treeResp.status}): ${this.extractApiError(treeResp)}`
			);
		}

		const treeJson = treeResp.json as {
			tree?: { path: string; type: string; sha: string }[];
			truncated?: boolean;
		};

		if (treeJson.truncated) {
			const msg =
				"Hyena Pull: GitHub truncated the tree listing (repo too large for a single recursive request). Some files may not sync.";
			console.error(msg);
			new Notice(msg);
		}

		const remoteFiles = (treeJson.tree ?? [])
			.filter((entry) => entry.type === "blob")
			.filter((entry) => !isExcludedPath(entry.path));

		const remoteMap = new Map<string, string>(remoteFiles.map((f) => [f.path, f.sha]));
		const previousTree = this.state.lastTree ?? {};

		const toFetch: string[] = [];
		for (const [path, sha] of remoteMap.entries()) {
			if (previousTree[path] !== sha) {
				toFetch.push(path);
			}
		}

		const toDelete = Object.keys(previousTree).filter(
			(path) => !remoteMap.has(path) && !isExcludedPath(path)
		);

		let pulledCount = 0;
		let deletedCount = 0;
		let errorCount = 0;

		for (const path of toFetch) {
			try {
				await this.fetchAndWrite(owner, repo, headSha, path);
				pulledCount++;
			} catch (e) {
				errorCount++;
				console.error(`Hyena Pull: failed to fetch/write "${path}"`, e);
			}
		}

		for (const path of toDelete) {
			try {
				const exists = await this.app.vault.adapter.exists(path);
				if (exists) {
					await this.app.vault.adapter.remove(path);
				}
				deletedCount++;
			} catch (e) {
				errorCount++;
				console.error(`Hyena Pull: failed to delete "${path}"`, e);
			}
		}

		const newTree: Record<string, string> = {};
		for (const [path, sha] of remoteMap.entries()) {
			newTree[path] = sha;
		}
		this.state.lastSha = headSha;
		this.state.lastTree = newTree;
		await this.persist();

		if (errorCount > 0) {
			new Notice(
				`Hyena Pull: Pulled ${pulledCount} files, deleted ${deletedCount}. ${errorCount} error(s) — see console.`
			);
		} else {
			new Notice(`Hyena Pull: Pulled ${pulledCount} files, deleted ${deletedCount}.`);
		}
	}

	private async ensureParentDirs(path: string): Promise<void> {
		const parts = path.split("/");
		parts.pop(); // drop filename
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			const exists = await this.app.vault.adapter.exists(current);
			if (!exists) {
				await this.app.vault.adapter.mkdir(current);
			}
		}
	}

	private async fetchAndWrite(owner: string, repo: string, ref: string, path: string): Promise<void> {
		const contentResp = await requestUrl({
			url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
				repo
			)}/contents/${encodeApiPath(path)}?ref=${encodeURIComponent(ref)}`,
			headers: this.apiHeaders({ Accept: "application/vnd.github.raw+json" }),
			throw: false,
		});

		if (contentResp.status !== 200) {
			throw new Error(`HTTP ${contentResp.status} for "${path}": ${this.extractApiError(contentResp)}`);
		}

		await this.ensureParentDirs(path);
		await this.app.vault.adapter.writeBinary(path, contentResp.arrayBuffer);
	}
}

class HyenaPullSettingTab extends PluginSettingTab {
	plugin: HyenaPullPlugin;

	constructor(app: App, plugin: HyenaPullPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Hyena Pull" });
		containerEl.createEl("p", {
			text: "Pull-only one-way sync from a GitHub repository. This plugin never pushes, commits, or writes back to GitHub.",
		});

		new Setting(containerEl)
			.setName("GitHub token")
			.setDesc("Personal access token with read access to the repository contents.")
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("ghp_...")
					.setValue(this.plugin.settings.token)
					.onChange(async (value) => {
						this.plugin.settings.token = value.trim();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Owner")
			.setDesc("GitHub repository owner (user or organization).")
			.addText((text) =>
				text
					.setPlaceholder("kna1967")
					.setValue(this.plugin.settings.owner)
					.onChange(async (value) => {
						this.plugin.settings.owner = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Repo")
			.setDesc("GitHub repository name.")
			.addText((text) =>
				text
					.setPlaceholder("obsidian-vault")
					.setValue(this.plugin.settings.repo)
					.onChange(async (value) => {
						this.plugin.settings.repo = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Branch")
			.setDesc("Branch to pull from.")
			.addText((text) =>
				text
					.setPlaceholder("main")
					.setValue(this.plugin.settings.branch)
					.onChange(async (value) => {
						this.plugin.settings.branch = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Pull on startup")
			.setDesc("Automatically pull when Obsidian starts. Off by default.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.pullOnStartup).onChange(async (value) => {
					this.plugin.settings.pullOnStartup = value;
					await this.plugin.saveSettings();
				})
			);
	}
}
