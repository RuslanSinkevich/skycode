import { SkycodeDefaultTool, toolUseNames } from "@shared/tools"
import { AssistantMessageContent, TextStreamContent, ToolParamName, ToolUse, toolParamNames } from "." // Assuming types are defined in index.ts or a similar file

// parseAssistantmessageV1 removed in #

// [SKYCODE] Qwen3-Coder-family models carry their own XML tool grammar and leak it into ours:
// instead of `<regex>value</regex>` they emit generic wrappers — `<parameter_name>regex</parameter_name>`,
// `<parameter1_name>regex</parameter1_name>` or `<parameter2>value</parameter2>` — where names and
// values alternate across sibling tags. The streaming loop can't map those tags to a param, so the
// turn used to die with "without value for required parameter". `extractAliasParams` recovers them
// from a finished tool block; it only ever fills gaps, never overrides a normally parsed value.
const ALIAS_PARAM_TAG_SOURCE = "<(parameter\\d*(?:_name|_value)?)>"
const ALIAS_PARAM_TAG_RE = new RegExp(ALIAS_PARAM_TAG_SOURCE)
const ALIAS_PARAM_TRAILING_CLOSE_RE = /<\/parameter\d*(?:_name|_value)?>\s*$/

function extractAliasParams(toolContent: string): Partial<Record<ToolParamName, string>> {
	const found: Partial<Record<ToolParamName, string>> = {}
	const knownParams = toolParamNames as readonly string[]
	const openTagRe = new RegExp(ALIAS_PARAM_TAG_SOURCE, "g")
	let pendingName: ToolParamName | undefined
	let match: RegExpExecArray | null

	// biome-ignore lint/suspicious/noAssignInExpressions: standard exec loop
	while ((match = openTagRe.exec(toolContent)) !== null) {
		const closeTag = `</${match[1]}>`
		const valueStart = match.index + match[0].length
		const closeIndex = toolContent.indexOf(closeTag, valueStart)
		if (closeIndex === -1) {
			break // Unterminated tag — nothing reliable left to read
		}
		const content = toolContent.slice(valueStart, closeIndex).trim()
		openTagRe.lastIndex = closeIndex + closeTag.length

		if (knownParams.includes(content)) {
			// A name-only tag. The value is either the next sibling tag's content or the
			// bare text right after it (these models often leave that text unwrapped).
			pendingName = content as ToolParamName
			const rest = toolContent.slice(openTagRe.lastIndex)
			const nextTagIndex = rest.search(ALIAS_PARAM_TAG_RE)
			const between = (nextTagIndex === -1 ? rest : rest.slice(0, nextTagIndex))
				.replace(ALIAS_PARAM_TRAILING_CLOSE_RE, "")
				.trim()
			if (between) {
				found[pendingName] ??= between
				pendingName = undefined
			}
			continue
		}

		if (pendingName) {
			found[pendingName] ??= content
			pendingName = undefined
		}
	}

	return found
}

function applyAliasParamRepair(toolUse: ToolUse, toolContent: string): void {
	if (!toolContent.includes("<parameter")) {
		return
	}
	for (const [name, value] of Object.entries(extractAliasParams(toolContent))) {
		if (toolUse.params[name as ToolParamName] === undefined) {
			toolUse.params[name as ToolParamName] = value
		}
	}
}

/**
 * @description **Version 2**
 * Parses an assistant message string potentially containing mixed text and tool usage blocks
 * marked with XML-like tags into an array of structured content objects.
 *
 * This version aims for efficiency by avoiding the character-by-character accumulator of V1.
 * It iterates through the string using an index `i`. At each position, it checks if the substring
 * *ending* at `i` matches any known opening or closing tags for tools or parameters using `startsWith`
 * with an offset.
 * It uses pre-computed Maps (`toolUseOpenTags`, `toolParamOpenTags`) for quick tag lookups.
 * State is managed using indices (`currentTextContentStart`, `currentToolUseStart`, `currentParamValueStart`)
 * pointing to the start of the current block within the original `assistantMessage` string.
 * Slicing is used to extract content only when a block (text, parameter, or tool use) is completed.
 * Special handling for `write_to_file` and `new_rule` content parameters is included, using `indexOf`
 * and `lastIndexOf` on the relevant slice to handle potentially nested closing tags.
 * If the input string ends mid-block, the last open block is added and marked as partial.
 *
 * @param assistantMessage The raw string output from the assistant.
 * @returns An array of `AssistantMessageContent` objects, which can be `TextContent` or `ToolUse`.
 *          Blocks that were not fully closed by the end of the input string will have their `partial` flag set to `true`.
 */
export function parseAssistantMessageV2(assistantMessage: string): AssistantMessageContent[] {
	const contentBlocks: AssistantMessageContent[] = []
	let currentTextContentStart = 0 // Index where the current text block started
	let currentTextContent: TextStreamContent | undefined
	let currentToolUseStart = 0 // Index *after* the opening tag of the current tool use
	let currentToolUse: ToolUse | undefined
	let currentParamValueStart = 0 // Index *after* the opening tag of the current param
	let currentParamName: ToolParamName | undefined
	// [SKYCODE] Some weaker/OpenHands-trained models emit tool params as
	// `<parameter=name>value</parameter>` or `<parameter>name>value</parameter>`
	// instead of `<name>value</name>`. When a param was opened via one of those
	// aliases, this also accepts a bare `</parameter>` as its closing tag.
	let currentParamAltClose = false

	// Precompute tags for faster lookups
	const toolUseOpenTags = new Map<string, SkycodeDefaultTool>()
	const toolParamOpenTags = new Map<string, ToolParamName>()
	for (const name of toolUseNames) {
		toolUseOpenTags.set(`<${name}>`, name)
	}
	for (const name of toolParamNames) {
		toolParamOpenTags.set(`<${name}>`, name)
	}

	const len = assistantMessage.length
	for (let i = 0; i < len; i++) {
		const currentCharIndex = i

		// --- State: Parsing a Tool Parameter ---
		if (currentToolUse && currentParamName) {
			const closeTag = `</${currentParamName}>`
			const altCloseTag = "</parameter>"
			// Check if the string *ending* at index `i` matches the closing tag
			const matchesCloseTag =
				currentCharIndex >= closeTag.length - 1 &&
				assistantMessage.startsWith(
					closeTag,
					currentCharIndex - closeTag.length + 1, // Start checking from potential start of tag
				)
			// [SKYCODE] Also accept `</parameter>` when the param was opened via the
			// `<parameter=name>` / `<parameter>name>` alias (see below).
			const matchesAltCloseTag =
				!matchesCloseTag &&
				currentParamAltClose &&
				currentCharIndex >= altCloseTag.length - 1 &&
				assistantMessage.startsWith(altCloseTag, currentCharIndex - altCloseTag.length + 1)
			if (matchesCloseTag || matchesAltCloseTag) {
				const usedCloseTag = matchesCloseTag ? closeTag : altCloseTag
				// Found the closing tag for the parameter
				const value = assistantMessage
					.slice(
						currentParamValueStart, // Start after the opening tag
						currentCharIndex - usedCloseTag.length + 1, // End before the closing tag
					)
					.trim()
				// [SKYCODE] Несколько <release> в одном вызове — объединяем, а не берём последний
				const previous = currentToolUse.params[currentParamName]
				currentToolUse.params[currentParamName] =
					currentParamName === "release" && previous ? `${previous}; ${value}` : value
				currentParamName = undefined // Go back to parsing tool content
				currentParamAltClose = false
				// We don't continue loop here, need to check for tool close or other params at index i
			} else {
				continue // Still inside param value, move to next char
			}
		}

		// --- State: Parsing a Tool Use (but not a specific parameter) ---
		if (currentToolUse && !currentParamName) {
			// Ensure we are not inside a parameter already
			// Check if starting a new parameter
			let startedNewParam = false
			for (const [tag, paramName] of toolParamOpenTags.entries()) {
				if (currentCharIndex >= tag.length - 1 && assistantMessage.startsWith(tag, currentCharIndex - tag.length + 1)) {
					currentParamName = paramName
					currentParamValueStart = currentCharIndex + 1 // Value starts after the tag
					startedNewParam = true
					break
				}
			}
			if (startedNewParam) {
				continue // Handled start of param, move to next char
			}

			// [SKYCODE] Fallback for models that emit params as `<parameter=name>value</parameter>`
			// or `<parameter>name>value</parameter>` instead of `<name>value</name>` (a format
			// bled through from OpenHands/SWE-agent-style training data on some open-weight models).
			// Only triggers when the name right after the alias tag is a known param name, so it
			// can't misfire on well-formed tool content from models that already follow our format.
			{
				const eqAliasTag = "<parameter="
				const bareAliasTag = "<parameter>"
				let aliasTag: string | undefined
				if (
					currentCharIndex >= eqAliasTag.length - 1 &&
					assistantMessage.startsWith(eqAliasTag, currentCharIndex - eqAliasTag.length + 1)
				) {
					aliasTag = eqAliasTag
				} else if (
					currentCharIndex >= bareAliasTag.length - 1 &&
					assistantMessage.startsWith(bareAliasTag, currentCharIndex - bareAliasTag.length + 1)
				) {
					aliasTag = bareAliasTag
				}

				if (aliasTag) {
					const nameEnd = assistantMessage.indexOf(">", currentCharIndex + 1)
					if (nameEnd !== -1) {
						const candidate = assistantMessage.slice(currentCharIndex + 1, nameEnd)
						if ((toolParamNames as readonly string[]).includes(candidate)) {
							currentParamName = candidate as ToolParamName
							currentParamValueStart = nameEnd + 1
							currentParamAltClose = true
							i = nameEnd // Skip past the consumed name/`>`; loop's i++ moves beyond it
							continue
						}
					}
				}
			}

			// Check if closing the current tool use
			const toolCloseTag = `</${currentToolUse.name}>`
			if (
				currentCharIndex >= toolCloseTag.length - 1 &&
				assistantMessage.startsWith(toolCloseTag, currentCharIndex - toolCloseTag.length + 1)
			) {
				// End of the tool use found
				// Special handling for content params *before* finalizing the tool
				const toolContentSlice = assistantMessage.slice(
					currentToolUseStart, // From after the tool opening tag
					currentCharIndex - toolCloseTag.length + 1, // To before the tool closing tag
				)

				// Check if content parameter needs special handling (write_to_file/new_rule)
				// This check is important if the closing </content> tag was missed by the parameter parsing logic
				// (e.g., if content is empty or parsing logic prioritizes tool close)
				const contentParamName: ToolParamName = "content"
				if (
					currentToolUse.name === "write_to_file" /* || currentToolUse.name === "new_rule" */ &&
					toolContentSlice.includes(`<${contentParamName}>`)
				) {
					const contentStartTag = `<${contentParamName}>`
					const contentEndTag = `</${contentParamName}>`
					const contentStart = toolContentSlice.indexOf(contentStartTag)
					// Use lastIndexOf for robustness against nested tags
					const contentEnd = toolContentSlice.lastIndexOf(contentEndTag)

					if (contentStart !== -1 && contentEnd !== -1 && contentEnd > contentStart) {
						const contentValue = toolContentSlice.slice(contentStart + contentStartTag.length, contentEnd).trim()
						currentToolUse.params[contentParamName] = contentValue
					}
				}

				// [SKYCODE] Recover params the model wrapped in generic `<parameter…>` tags
				applyAliasParamRepair(currentToolUse, toolContentSlice)

				currentToolUse.partial = false // Mark as complete
				contentBlocks.push(currentToolUse)
				currentToolUse = undefined // Reset state
				currentTextContentStart = currentCharIndex + 1 // Potential text starts after this tag
				continue // Move to next char
			}
			// If not starting a param and not closing the tool, continue accumulating tool content implicitly
			continue
		}

		// --- State: Parsing Text / Looking for Tool Start ---
		if (!currentToolUse) {
			// Check if starting a new tool use
			let startedNewTool = false
			for (const [tag, toolName] of toolUseOpenTags.entries()) {
				if (currentCharIndex >= tag.length - 1 && assistantMessage.startsWith(tag, currentCharIndex - tag.length + 1)) {
					// End current text block if one was active
					if (currentTextContent) {
						currentTextContent.content = assistantMessage
							.slice(
								currentTextContentStart, // From where text started
								currentCharIndex - tag.length + 1, // To before the tool tag starts
							)
							.trim()
						currentTextContent.partial = false // Ended because tool started
						if (currentTextContent.content.length > 0) {
							contentBlocks.push(currentTextContent)
						}
						currentTextContent = undefined
					} else {
						// Check for any text between the last block and this tag
						const potentialText = assistantMessage
							.slice(
								currentTextContentStart, // From where text *might* have started
								currentCharIndex - tag.length + 1, // To before the tool tag starts
							)
							.trim()
						if (potentialText.length > 0) {
							contentBlocks.push({
								type: "text",
								content: potentialText,
								partial: false,
							})
						}
					}

					// Start the new tool use
					currentToolUse = {
						type: "tool_use",
						name: toolName,
						params: {},
						partial: true, // Assume partial until closing tag is found
					}
					currentToolUseStart = currentCharIndex + 1 // Tool content starts after the opening tag
					startedNewTool = true
					break
				}
			}

			if (startedNewTool) {
				continue // Handled start of tool, move to next char
			}

			// If not starting a tool, it must be text content
			if (!currentTextContent) {
				// Start a new text block if we aren't already in one
				currentTextContentStart = currentCharIndex // Text starts at the current character
				// Check if the current char is the start of potential text *immediately* after a tag
				// This needs the previous state - simpler to let slicing handle it later.
				// Resetting start index accurately is key.
				// It should be the index *after* the last processed tag.
				// The logic managing currentTextContentStart after closing tags handles this.

				currentTextContent = {
					type: "text",
					content: "", // Will be determined by slicing at the end or when a tool starts
					partial: true,
				}
			}
			// Continue accumulating text implicitly; content is extracted later.
		}
	} // End of loop

	// --- Finalization after loop ---

	// Finalize any open parameter within an open tool use
	if (currentToolUse && currentParamName) {
		currentToolUse.params[currentParamName] = assistantMessage
			.slice(currentParamValueStart) // From param start to end of string
			.trim()
		// Tool use remains partial
	}

	// Finalize any open tool use (which might contain the finalized partial param)
	if (currentToolUse) {
		// [SKYCODE] Same alias recovery for a tool block whose closing tag never arrived —
		// an unclosed block still gets executed once the stream ends.
		applyAliasParamRepair(currentToolUse, assistantMessage.slice(currentToolUseStart))
		// Tool use is partial because the loop finished before its closing tag
		contentBlocks.push(currentToolUse)
	}
	// Finalize any trailing text content
	// Only possible if a tool use wasn't open at the very end
	else if (currentTextContent) {
		currentTextContent.content = assistantMessage
			.slice(currentTextContentStart) // From text start to end of string
			.trim()
		// Text is partial because the loop finished
		if (currentTextContent.content.length > 0) {
			contentBlocks.push(currentTextContent)
		}
	}

	return contentBlocks
}
