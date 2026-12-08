import type { ToggleAgentsRuleRequest } from "@shared/proto/skycode/file"
import { SkycodeRulesToggles } from "@shared/proto/skycode/file"
import type { Controller } from "../index"

// Deprecated RPC retained for older clients. Only native Skycode rules are active.
export async function toggleAgentsRule(_controller: Controller, _request: ToggleAgentsRuleRequest): Promise<SkycodeRulesToggles> {
	return SkycodeRulesToggles.create({ toggles: {} })
}
