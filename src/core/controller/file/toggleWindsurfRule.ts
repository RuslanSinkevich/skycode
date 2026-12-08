import type { ToggleWindsurfRuleRequest } from "@shared/proto/skycode/file"
import { SkycodeRulesToggles } from "@shared/proto/skycode/file"
import type { Controller } from "../index"

// Deprecated RPC retained for older clients. Only native Skycode rules are active.
export async function toggleWindsurfRule(
	_controller: Controller,
	_request: ToggleWindsurfRuleRequest,
): Promise<SkycodeRulesToggles> {
	return SkycodeRulesToggles.create({ toggles: {} })
}
