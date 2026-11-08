import { describe, it } from "mocha"
import "should"
import { parseSlashCommands } from "@core/slash-commands"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { commandNameOf, renderStepsAsInstructions, resolveScenario, SLASH_COMMAND_IN_TEXT } from "../resolveCommand"

describe("resolveScenario", () => {
	const local = { "/p/.skycoderules/workflows/review.yaml": true, "/p/.skycoderules/workflows/off.md": false }
	const global = { "/g/Workflows/review.md": true, "/g/Workflows/проверка.md": true }

	it("finds a scenario by name without extension, project first", () => {
		const found = resolveScenario("review", local, global)
		found!.fullPath.should.equal("/p/.skycoderules/workflows/review.yaml")
		found!.multiStep.should.be.true()
	})

	it("an exact file name wins over a name without extension", () => {
		resolveScenario("review.md", local, global)!.fullPath.should.equal("/g/Workflows/review.md")
	})

	it("supports non-Latin names and skips disabled ones", () => {
		resolveScenario("проверка", local, global)!.multiStep.should.be.false()
		;(resolveScenario("off", local, global) === undefined).should.be.true()
	})

	it("command regex accepts Cyrillic and ignores paths", () => {
		"сделай /проверка сейчас".match(SLASH_COMMAND_IN_TEXT)![2].should.equal("проверка")
		;("src/review".match(SLASH_COMMAND_IN_TEXT) === null).should.be.true()
		commandNameOf("C:\\x\\Workflows\\deploy.yml").should.equal("deploy")
	})

	it("renders only enabled steps in order", () => {
		const text = renderStepsAsInstructions({
			name: "Ревью",
			version: 1,
			requiresInput: false,
			steps: [
				{ name: "A", prompt: "do A", enabled: true, visible: true },
				{ name: "B", prompt: "do B", enabled: false, visible: true },
				{ name: "C", prompt: "do C", enabled: true, visible: true },
			],
		})
		text.should.containEql("Step 1 of 2: A")
		text.should.containEql("Step 2 of 2: C")
		text.should.not.containEql("do B")
	})
})

describe("parseSlashCommands with scenarios", () => {
	it("injects a text scenario by name without extension and a step scenario as a step list", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-scn-"))
		try {
			const md = path.join(dir, "проверка.md")
			const yaml = path.join(dir, "review.yaml")
			await fs.writeFile(md, "Проверь тесты", "utf8")
			await fs.writeFile(
				yaml,
				"name: Review\nversion: 1\nrequiresInput: false\nsteps:\n  - name: Read\n    prompt: read the diff\n  - name: Report\n    prompt: write a summary\n",
				"utf8",
			)
			const toggles = { [md]: true, [yaml]: true }

			const text = await parseSlashCommands("<task>/проверка пожалуйста</task>", toggles, {}, "ulid")
			text.processedText.should.containEql("Проверь тесты")
			text.processedText.should.not.containEql("/проверка")

			const steps = await parseSlashCommands("<feedback>/review</feedback>", toggles, {}, "ulid")
			steps.processedText.should.containEql("Step 1 of 2: Read")
			steps.processedText.should.not.containEql("steps:")
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})
