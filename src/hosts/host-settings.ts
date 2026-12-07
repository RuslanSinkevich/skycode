/** Platform configuration and window focus are supplied by the selected host. */
export interface HostConfiguration {
	get<T>(key: string): T | undefined
	get<T>(key: string, defaultValue: T): T
}

export interface HostSettings {
	getConfiguration(section: string): HostConfiguration
	isWindowFocused(): boolean
	getLatestTerminalOutput?(): Promise<string>
	openVisual?(title: string, html: string): void
	updateConfiguration?(section: string, key: string, value: unknown): PromiseLike<void>
	withProgress?(title: string, task: (progress: HostProgress) => Promise<void>): PromiseLike<void>
}

export interface HostProgress {
	report(value: { message?: string; increment?: number }): void
}

function defaultGet<T>(key: string): T | undefined
function defaultGet<T>(key: string, defaultValue: T): T
function defaultGet<T>(_key: string, defaultValue?: T): T | undefined {
	return defaultValue
}

let host: HostSettings = {
	getConfiguration: () => ({ get: defaultGet }),
	isWindowFocused: () => false,
}

export function registerHostSettings(settings: HostSettings): void {
	host = settings
}

export function getHostConfiguration(section: string): HostConfiguration {
	return host.getConfiguration(section)
}

export function isHostWindowFocused(): boolean {
	return host.isWindowFocused()
}

export async function updateHostConfiguration(section: string, key: string, value: unknown): Promise<void> {
	if (!host.updateConfiguration) throw new Error("Configuration writes are not supported by this host")
	await host.updateConfiguration(section, key, value)
}

export function withHostProgress(title: string, task: (progress: HostProgress) => Promise<void>): PromiseLike<void> {
	return host.withProgress ? host.withProgress(title, task) : task({ report() {} })
}

export async function getHostTerminalOutput(): Promise<string> {
	if (!host.getLatestTerminalOutput) throw new Error("No active editor terminal in this host")
	return host.getLatestTerminalOutput()
}

export function openHostVisual(title: string, html: string): void {
	if (!host.openVisual) throw new Error("Visual panels are not available in this host")
	host.openVisual(title, html)
}
