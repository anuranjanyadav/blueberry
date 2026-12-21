/*--------------------------------------------------------------------------------------
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IVoidSettingsService } from '../common/voidSettingsService.js';
import { IRefreshModelService } from '../common/refreshModelService.js';
import { ICodebaseIndexService } from './codebaseIndexService.js';
import { VOID_OPEN_SETTINGS_ACTION_ID } from './voidSettingsPane.js';

// Providers that run on the user's own machine when their endpoint is local.
const LOCAL_PROVIDERS = new Set(['ollama', 'vLLM', 'lmStudio']);

const isLocalEndpoint = (endpoint: string | undefined) => {
	if (!endpoint) return false;
	try {
		const host = new URL(endpoint).hostname;
		return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
	} catch {
		return false;
	}
};

/**
 * Blueberry: a status bar item that shows which AI model the chat uses and whether it runs on this Mac.
 *   🫐 qwen2.5-coder:1.5b · offline   (model ready, running locally)
 *   🫐 Starting local AI…            (bundled Ollama still starting)
 *   🫐 AI not running                 (Ollama could not be reached)
 * Clicking it opens Blueberry's AI settings, where the model can be changed.
 */
class BlueberryStatusBarContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.blueberryStatusBar';

	private readonly entry: IStatusbarEntryAccessor;

	constructor(
		@IStatusbarService statusbarService: IStatusbarService,
		@IVoidSettingsService private readonly settingsService: IVoidSettingsService,
		@IRefreshModelService private readonly refreshModelService: IRefreshModelService,
	) {
		super();
		this.entry = this._register(statusbarService.addEntry(this.compute(), 'blueberry.aiStatus', StatusbarAlignment.RIGHT, 100));
		this._register(this.settingsService.onDidChangeState(() => this.update()));
		this._register(this.refreshModelService.onDidChangeState(() => this.update()));
	}

	private update() {
		this.entry.update(this.compute());
	}

	private compute(): IStatusbarEntry {
		const name = 'Blueberry AI';
		const command = VOID_OPEN_SETTINGS_ACTION_ID;
		const selection = this.settingsService.state.modelSelectionOfFeature['Chat'];

		if (selection) {
			const { providerName, modelName } = selection;
			const endpoint = (this.settingsService.state.settingsOfProvider as Record<string, { endpoint?: string }>)[providerName]?.endpoint;
			const onDevice = LOCAL_PROVIDERS.has(providerName) && isLocalEndpoint(endpoint);
			return {
				name,
				command,
				text: `🫐 ${modelName} · ${onDevice ? 'offline' : 'online'}`,
				ariaLabel: `Blueberry AI: ${modelName}, ${onDevice ? 'running on this Mac' : 'uses an online service'}`,
				tooltip: onDevice
					? `${modelName} runs on this Mac. Your code never leaves it, and no internet is needed.\nClick to change the model.`
					: `${modelName} runs on an online service (${providerName}). Your code is sent there.\nClick to change the model.`,
				kind: onDevice ? 'standard' : 'warning',
			};
		}

		const ollamaState = this.refreshModelService.state.ollama.state;
		if (ollamaState === 'error') {
			return {
				name,
				command,
				text: '🫐 AI not running',
				ariaLabel: 'Blueberry AI is not running',
				tooltip: 'Blueberry could not reach its local AI server. Try restarting Blueberry.\nClick to open AI settings.',
				kind: 'warning',
			};
		}

		return {
			name,
			command,
			text: '🫐 Starting local AI…',
			ariaLabel: 'Blueberry AI is starting',
			tooltip: 'The local AI model is loading. This takes a few seconds after Blueberry opens.',
		};
	}
}

/** Blueberry: shows progress while @codebase is indexing the project. */
class CodebaseIndexStatusBarContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.blueberryCodebaseIndexStatusBar';

	private readonly entry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());

	constructor(
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@ICodebaseIndexService private readonly codebaseIndexService: ICodebaseIndexService,
	) {
		super();
		this._register(this.codebaseIndexService.onDidChangeState(() => this.update()));
	}

	private update() {
		const { isIndexing, done, total } = this.codebaseIndexService.state;
		if (!isIndexing) {
			this.entry.clear();
			return;
		}
		const text = `Indexing code ${Math.floor(100 * done / total)}%`;
		const entry: IStatusbarEntry = {
			name: 'Blueberry Codebase Index',
			text: `$(sync~spin) ${text}`,
			ariaLabel: text,
			tooltip: `Preparing @codebase search on this Mac (${done} of ${total} pieces of code).\nYou can already use it. Results get better as this finishes.`,
		};
		if (this.entry.value) { this.entry.value.update(entry); }
		else { this.entry.value = this.statusbarService.addEntry(entry, 'blueberry.codebaseIndex', StatusbarAlignment.RIGHT, 101); }
	}
}

registerWorkbenchContribution2(CodebaseIndexStatusBarContribution.ID, CodebaseIndexStatusBarContribution, WorkbenchPhase.AfterRestored);
registerWorkbenchContribution2(BlueberryStatusBarContribution.ID, BlueberryStatusBarContribution, WorkbenchPhase.AfterRestored);
